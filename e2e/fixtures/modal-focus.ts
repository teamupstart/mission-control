import { expect, type Locator } from "@playwright/test";

/** An open dialog holds the keyboard: focus is in it, and Tab goes round it in both directions. */
export async function expectKeepsFocus(dialog: Locator): Promise<void> {
  const inside = dialog.locator(":focus");
  await expect(inside).toHaveCount(1);
  const stops = await dialog.locator("button:enabled, input:enabled, textarea:enabled, select:enabled, a[href]").count();
  for (const key of ["Tab", "Shift+Tab"]) {
    // One more than there are stops, so it has to come round.
    for (let press = 0; press <= stops; press += 1) {
      await dialog.page().keyboard.press(key);
      await expect(inside).toHaveCount(1);
    }
  }
}
