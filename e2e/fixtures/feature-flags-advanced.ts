import { expect, type Page } from "@playwright/test";

/**
 * Settings > Feature flags lists default-on flags under a collapsed **Advanced**. Open the page
 * when a base URL is given, then expand Advanced so a default-on flag's switch can be reached.
 */
export async function openFeatureFlagsAdvanced(page: Page, baseURL?: string): Promise<void> {
  if (baseURL) await page.goto(baseURL + "/#/settings/feature-flags");
  const advanced = page.getByRole("button", { name: /Advanced/ });
  await expect(advanced).toBeVisible();
  if (await advanced.getAttribute("aria-expanded") !== "true") await advanced.click();
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
}

/**
 * Store an explicit choice for one flag, as its Settings switch would. A spec that needs a
 * default-on flag off says so with this rather than relying on the registry's default.
 */
export async function setFeatureFlag(baseURL: string, id: string, enabled: boolean): Promise<void> {
  const response = await fetch(baseURL + "/api/feature-flags", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  if (!response.ok) throw new Error(`Could not set ${id} to ${enabled}: ${response.status}`);
}
