import { expect, type Locator } from "@playwright/test";

/**
 * Session history cards split their status words across a flag and a line, so a spec reads
 * each piece where a person reads it rather than one joined sentence.
 */

/** An episode card's disposition kicker and its state flag. */
export async function expectEpisodeStatus(card: Locator, disposition: string, state: string, options?: { timeout?: number }): Promise<void> {
  await expect(card.locator(".mh-kind")).toHaveText(disposition, options);
  await expect(card.locator(".mh-state")).toHaveText(state, options);
}

/**
 * A checkout's return flag and its recovery diff line. The path tail is what is on screen; the
 * full path stays in the text for assistive technology and in the group's accessible name.
 */
export async function expectCheckoutStatus(
  checkout: Locator,
  status: { path?: string; flag: "Held for guarded recovery" | "Returned"; diff: string | RegExp },
  options?: { timeout?: number },
): Promise<void> {
  await expect(checkout.locator(".mh-stat")).toHaveText(status.flag, options);
  await expect(checkout.locator(".mh-diff")).toContainText(status.diff, options);
  if (status.path) {
    // The visible tail exactly: its last two segments behind "…/", or a short path whole.
    const segments = status.path.split("/").filter(Boolean);
    await expect(checkout.locator(".mh-path [aria-hidden]")).toHaveText(segments.length > 2 ? `…/${segments.slice(-2).join("/")}` : status.path);
    await expect(checkout.locator(".mh-path .sr-only")).toHaveText(status.path);
    // The full path is for assistive technology only: the shared `.sr-only` rule collapses it to a
    // clipped 1px box, so on screen the path box holds the tail alone. Text checks ignore
    // visibility, so measure it.
    const hidden = await checkout.locator(".mh-path .sr-only").evaluate(el => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return { width: box.width, height: box.height, position: style.position, clip: style.clip };
    });
    expect(hidden).toEqual({ width: 1, height: 1, position: "absolute", clip: "rect(0px, 0px, 0px, 0px)" });
    const pathBox = await checkout.locator(".mh-path").evaluate(el => ({ box: el.getBoundingClientRect().width, tail: el.querySelector("[aria-hidden]")!.getBoundingClientRect().width }));
    expect(pathBox.box, "the path box is no wider than its visible tail").toBeLessThanOrEqual(Math.ceil(pathBox.tail) + 1);
  }
}
