import { captureCard, holdToTalk, runningAgent } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";

const CALL_SIGNS = ["Alder", "Birch", "Cedar", "Dahlia", "Elm", "Fern", "Grove", "Hazel", "Iris", "Juniper",
  "Kestrel", "Laurel", "Maple", "Nettle", "Olive", "Poppy", "Quill", "Rowan", "Sage", "Thistle"];

/**
 * A push-to-talk hold that names nobody offers every running agent. With twenty running the card
 * used to grow past the screen; its rows now show about five at a time and the rest scroll, while
 * the heading, the hint and Cancel stay in view. No model tokens are spent: the agents are faked.
 */
test("a Who is this for? card with twenty agents shows about five rows and scrolls to the twentieth", async ({ daemon, dashboard: page }) => {
  test.setTimeout(300_000);
  for (const callSign of CALL_SIGNS) await runningAgent(page, daemon, callSign);
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    await hold("check the deploy logs");
    const card = page.getByRole("status").filter({ hasText: "Who is this for?" });
    const list = card.getByRole("group", { name: "Who is this for?" });
    const rows = list.getByRole("button");
    await expect(rows).toHaveCount(CALL_SIGNS.length);
    await expect(card.getByRole("button", { name: "Cancel" })).toBeInViewport();
    await expect(card.getByText("Say a recipient’s name or click a row.")).toBeInViewport();

    // Bounded to about five rows: more than five, fewer than six, and the rest are scrolled away.
    const { height, row, gap, scrollable } = await list.evaluate(element => {
      const first = element.querySelector<HTMLElement>(".vc-roster")!;
      return { height: element.getBoundingClientRect().height, row: first.getBoundingClientRect().height,
        gap: parseFloat(getComputedStyle(element).rowGap), scrollable: element.scrollHeight - element.clientHeight };
    });
    expect(height).toBeGreaterThan(5 * row + 4 * gap);
    expect(height).toBeLessThan(6 * row + 5 * gap);
    expect(scrollable).toBeGreaterThan(10 * row);
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.y).toBeGreaterThanOrEqual(0);
    await page.mouse.move(0, 0);
    await captureCard(card, "candidates-twenty-agents");

    // The keyboard reaches every row: tabbing down the list scrolls the twentieth into view.
    const last = rows.last();
    await rows.first().focus();
    for (let i = 1; i < CALL_SIGNS.length; i++) await page.keyboard.press("Tab");
    await expect(last).toBeFocused();
    expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const [listBox, lastBox] = [(await list.boundingBox())!, (await last.boundingBox())!];
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1);
    await captureCard(card, "candidates-twenty-agents-scrolled");

    // Clicking the twentieth row picks it.
    const name = (await last.locator(".vc-name").textContent())!;
    await last.click();
    await expect(page.getByRole("status").filter({ hasText: "check the deploy logs" }).filter({ hasText: name })
      .getByRole("button", { name: "Send now", exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);
  } finally {
    stop();
  }
});
