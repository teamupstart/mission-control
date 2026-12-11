import { mkdirSync } from "node:fs";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

// No model tokens are spent: the Persona is a built-in, and no agent is launched.

const PERSONA = "Code Risk Reviewer";
const EVIDENCE = artifactsDir("residents-persona-link");

test("a selected Persona links from the resident editor to its Library page", async ({
  dashboard: page,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/residents/new`);
  const editor = page.getByRole("region", { name: "New resident profile" });
  await editor.getByLabel("Name").fill("Linked resident");
  const picker = editor.getByRole("combobox", { name: "Persona" });

  // Nothing chosen, nothing to open.
  await expect(editor.getByRole("link", { name: /in the Library$/ })).toHaveCount(0);

  await picker.selectOption({ label: `${PERSONA} · built-in` });
  const link = editor.getByRole("link", { name: `View ${PERSONA} in the Library` });
  await expect(link).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await editor.getByRole("heading", { name: "Persona" }).scrollIntoViewIfNeeded().catch(() => {});
    await link.scrollIntoViewIfNeeded();
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.screenshot({ path: `${EVIDENCE}persona-link.png` });
  }

  // The profile has unsaved edits, so following the link goes through the same gate as every
  // other way out of the editor.
  const personaId = await picker.inputValue();
  expect(personaId).not.toBe("");
  await expect(link).toHaveAttribute("href", `#/library/personas/${encodeURIComponent(personaId)}`);

  await link.click();
  const gate = page.getByRole("dialog", { name: "Leave with unsaved changes" });
  await expect(gate).toBeVisible();
  await gate.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/#\/residents\/new$/);

  await link.click();
  await gate.getByRole("button", { name: "Discard and leave" }).click();
  await expect.poll(() => page.evaluate(() => location.hash))
    .toBe(`#/library/personas/${encodeURIComponent(personaId)}`);
  await expect(page.locator("section.persona-fields")).toBeVisible();
  await expect(page.locator("section.persona-fields").getByLabel("Name")).toHaveValue(PERSONA);
});
