import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";

// Gemini CLI as a resident harness, behind its preview flag: the editor does not offer it while
// the flag is off; with it on, a Gemini profile can pin a custom MCP server and shows the native
// compaction backstop, and its launch reaches `gemini --acp` (the no-token fake) with exactly
// Mission's server and the pinned one in `session/new`, the allowlist naming them, and a private
// home whose settings carry the backstop. The server's secret is on no command line and in no
// record.

const SECRET = "e2e-gemini-resident-secret-7731";
const EVIDENCE = artifactsDir("residents-gemini");

async function capture(target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

function harnessOptions(select: Locator): Promise<string[]> {
  return select.evaluate((element) => [...(element as HTMLSelectElement).options].map((option) => option.value));
}

async function newProfile(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  return page.getByRole("region", { name: "New resident profile" });
}

/** Every file the fake recorded, as text, for the secret scan. */
function recordedText(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

test("the resident editor and its MCP catalog offer Gemini CLI only while its preview flag is on", async ({ dashboard: page, daemon }) => {
  // The daemon's disposable Gemini home: one user-scope server the catalog reads.
  const geminiDir = join(daemon.home, "gemini-home", ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(join(geminiDir, "settings.json"), JSON.stringify({ mcpServers: { "gemini-global": { command: "gemini-global-mcp" } } }));

  const harness = (await newProfile(page, daemon)).getByRole("combobox", { name: "Harness" });
  expect(await harnessOptions(harness)).toEqual(["claude", "codex"]);
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("button", { name: "Custom MCP servers" }).click();
  let panel = page.getByRole("region", { name: "Custom MCP servers" });
  await expect(panel.getByRole("region", { name: "Claude Code global MCP servers" })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Gemini CLI global MCP servers" })).toHaveCount(0);
  await panel.getByRole("button", { name: "New server" }).click();
  await expect(panel.getByRole("form", { name: "New custom MCP server" }).getByRole("checkbox", { name: /Gemini CLI/ })).toHaveCount(0);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");
  const enabled = (await newProfile(page, daemon)).getByRole("combobox", { name: "Harness" });
  expect(await harnessOptions(enabled)).toEqual(["claude", "codex", "gemini"]);
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("button", { name: "Custom MCP servers" }).click();
  panel = page.getByRole("region", { name: "Custom MCP servers" });
  await expect(panel.getByRole("region", { name: "Gemini CLI global MCP servers" })).toContainText("gemini-global");
  await panel.getByRole("button", { name: "New server" }).click();
  await expect(panel.getByRole("form", { name: "New custom MCP server" }).getByRole("checkbox", { name: /Gemini CLI/ })).toBeChecked();
  await capture(panel, "gemini-custom-server-form");
});

test("a Gemini resident pins its MCP servers, carries the backstop, and launches on exactly that set", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");

  const created = await fetch(`${daemon.baseURL}/api/residents/mcp-servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "notes.custom", harnesses: ["gemini"], transport: {
        type: "stdio", command: process.execPath, env: [{ name: "API_KEY", secret: true, value: SECRET }],
      },
    }),
  });
  expect(created.status).toBe(201);

  const profile = await newProfile(page, daemon);
  await profile.getByLabel("Name").fill("Gemini Resident");
  await profile.getByRole("combobox", { name: "Persona" }).selectOption({ label: "Code Risk Reviewer · built-in" });
  await profile.getByRole("combobox", { name: "Harness" }).selectOption("gemini");
  await expect(profile.getByRole("combobox", { name: "Harness" })).toHaveValue("gemini");
  const sources = profile.getByRole("region", { name: "MCP servers" });
  await expect(sources).not.toContainText("cannot choose MCP servers");
  await sources.getByRole("combobox", { name: "Add an MCP server" }).selectOption({ label: "notes.custom" });
  await sources.getByRole("button", { name: "Add", exact: true }).click();
  await expect(profile).toContainText("Native backstop: active");
  // A spend cap needs a priced model; Gemini's default is a router whose model is unknown.
  await profile.getByRole("combobox", { name: "Model", exact: true }).selectOption("gemini-2.5-pro");
  await capture(profile, "gemini-profile");
  await profile.getByRole("button", { name: "Save" }).click();

  const saved = page.getByRole("region", { name: "Resident profile Gemini Resident" });
  await expect(saved).toContainText("Revision 1");
  await saved.getByRole("button", { name: "Launch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toContainText("notes.custom");
  await expectContentClearsBorder(dialog);
  await capture(dialog, "gemini-dispatch");
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await page.getByRole("button", { name: /^Residents - \d+ live$/ }).click();
  const live = page.getByRole("dialog", { name: "Residents" }).getByRole("region", { name: "Live" })
    .getByRole("listitem").filter({ hasText: "Gemini Resident" });
  await expect(live).toContainText("idle", { timeout: 60_000 });
  await capture(live, "gemini-live");

  const launches = recordsIn<{ argv: string[]; envHome: string | null; trustWorkspace: string | null }>(join(daemon.recordDir, "gemini"))
    .filter((record) => record.argv[0] === "--acp" && record.argv.includes("--allowed-mcp-server-names"));
  expect(launches.length).toBeGreaterThan(0);
  const launch = launches.at(-1)!;
  expect(launch.argv[launch.argv.indexOf("--allowed-mcp-server-names") + 1]).toBe("mission-control,notes.custom");
  expect(launch.trustWorkspace).toBe("true");
  const settings = JSON.parse(readFileSync(join(launch.envHome!, ".gemini", "settings.json"), "utf8")) as {
    mcpServers?: unknown; model?: { compressionThreshold?: number };
  };
  expect(settings.mcpServers).toBeUndefined();
  expect(settings.model?.compressionThreshold).toBe(0.7);

  const opened = recordsIn<{ params: { mcpServers?: Array<{ name: string }> } }>(
    join(daemon.recordDir, "gemini-acp"),
    (file) => file.startsWith("session_new-"),
  ).map((record) => (record.params.mcpServers ?? []).map((server) => server.name).sort());
  expect(opened).toContainEqual(["mission-control", "notes.custom"]);
  expect(recordedText(join(daemon.recordDir, "gemini"))).not.toContain(SECRET);
  expect(recordedText(join(daemon.recordDir, "gemini-acp"))).not.toContain(SECRET);
});
