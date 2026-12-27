import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Settings -> Models: Haiku 5.5 cheap-tier defaults and operator-configurable Voice routing.
 *
 * Verifies in the real dashboard against a real daemon (no model tokens spent):
 * 1. Cheap-tier background jobs and Foreman Triage default to `claude-haiku-5-5`.
 * 2. Enabling `voice` reveals the Voice routing row with an editable model combobox beside its
 *    provider combobox (and no effort combobox, because thinking remains fixed off).
 * 3. Voice routing defaults per provider to latest Haiku (`claude-haiku-5-5`), latest Luna
 *    (`gpt-6-luna`), and latest Hydrogen (`gemini-4-hydrogen`), persists operator overrides
 *    across reloads, and resets back to the provider default when cleared or when switching to
 *    an incompatible provider.
 */

const EVIDENCE = artifactsDir("settings-voice-routing-model");

async function shoot(page: Page, name: string, target: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/settings-voice-routing-model/${name}.png`);
}

async function openModels(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/#/settings/models`);
  await expect(page.getByRole("combobox", { name: "Task title provider", exact: true })).toBeEnabled();
}

async function commitSelect(page: Page, name: string, value: string): Promise<void> {
  const written = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/llm/config"
      && response.request().method() === "PUT",
  );
  await page.getByRole("combobox", { name, exact: true }).selectOption(value);
  const res = await written;
  expect(res.status()).toBe(200);
}

test("Settings > Models defaults cheap calls to Haiku 5.5 and lets operators configure Voice routing", async ({
  dashboard: page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 1400 });

  const enableVoice = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "voice", enabled: true },
  });
  expect(enableVoice.status()).toBe(200);

  await openModels(page, daemon.baseURL);

  // Cheap-tier background jobs and Foreman Triage default to claude-haiku-5-5.
  for (const name of ["Task title model", "Goal model", "Voice routing model", "Foreman Triage model"]) {
    await expect(
      page.getByRole("combobox", { name, exact: true }).getByRole("option").first(),
    ).toHaveText("Default - claude-haiku-5-5");
  }

  const routingRow = page.locator('[data-anchor="models/job-voice-routing"]');
  const voiceProvider = page.getByRole("combobox", { name: "Voice routing provider", exact: true });
  const voiceModel = page.getByRole("combobox", { name: "Voice routing model", exact: true });

  await expect(voiceProvider).toBeVisible();
  await expect(voiceModel).toBeVisible();
  // Thinking remains fixed off for Voice routing, so only provider and model comboboxes render.
  await expect(routingRow.getByRole("combobox")).toHaveCount(2);
  const effortRefusal = await page.request.put(`${daemon.baseURL}/api/llm/config`, {
    data: { efforts: { "voice-routing": "high" } },
  });
  expect(effortRefusal.status()).toBe(400);

  await shoot(page, "01-voice-routing-claude-default", routingRow);

  // Choosing a Claude model persists across reloads and pins the provider to Claude.
  await commitSelect(page, "Voice routing model", "claude-sonnet-5");
  await openModels(page, daemon.baseURL);
  await expect(voiceProvider).toHaveValue("claude");
  await expect(voiceModel).toHaveValue("claude-sonnet-5");
  await shoot(page, "02-voice-routing-claude-override", routingRow);

  // Switching to Codex drops the Claude model back to Codex's Luna default and allows overrides.
  await commitSelect(page, "Voice routing provider", "codex");
  await expect(voiceModel).toHaveValue("");
  await expect(voiceModel.getByRole("option").first()).toHaveText("Default - gpt-6-luna");
  await commitSelect(page, "Voice routing model", "gpt-6-sol");
  await openModels(page, daemon.baseURL);
  await expect(voiceProvider).toHaveValue("codex");
  await expect(voiceModel).toHaveValue("gpt-6-sol");

  // Switching to Gemini drops the Codex model back to Gemini's Hydrogen default and allows overrides.
  await commitSelect(page, "Voice routing provider", "gemini");
  await expect(voiceModel).toHaveValue("");
  await expect(voiceModel.getByRole("option").first()).toHaveText("Default - gemini-4-hydrogen");
  await shoot(page, "03-voice-routing-gemini-default", routingRow);
  await commitSelect(page, "Voice routing model", "gemini-4-carbon");
  await openModels(page, daemon.baseURL);
  await expect(voiceProvider).toHaveValue("gemini");
  await expect(voiceModel).toHaveValue("gemini-4-carbon");

  // Clearing the override returns to the provider default.
  await commitSelect(page, "Voice routing model", "");
  await openModels(page, daemon.baseURL);
  await expect(voiceModel).toHaveValue("");
  await expect(voiceModel.getByRole("option").first()).toHaveText("Default - gemini-4-hydrogen");
  const status = (await (await fetch(`${daemon.baseURL}/api/llm/status`)).json()) as {
    models: Record<string, { id: string; source: string }>;
  };
  expect(status.models["voice-routing"]).toEqual({
    job: "voice-routing",
    id: "gemini-4-hydrogen",
    source: "default",
    unsupported: null,
  });
});
