import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

// Gemini (Antigravity) as a resident harness, behind its preview flag: the editor does not offer
// it while the flag is off; with it on, the MCP catalog lists the operator's agy servers from
// `~/.gemini/config/mcp_config.json`, a Gemini profile can pin a custom MCP server, and its launch
// reaches `agy acp` (the no-token fake) with exactly Mission's server and the pinned one in
// `session/new`, from a private `--gemini-dir` whose `config` leaves the operator's servers out.
// agy has no compaction of its own, so the profile says the native backstop is unavailable. The
// server's secret is on no command line and in no record. A looping Gemini resident keeps a spend
// cap on any agy model Google publishes a rate for, and is refused one only on a model it does not.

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

/** The fixture operator's agy MCP config: `$HOME/.gemini/config/mcp_config.json`. */
function writeOperatorAgyServers(daemon: DaemonHandle, servers: Record<string, unknown>): string {
  const config = join(daemon.home, ".gemini", "config");
  mkdirSync(config, { recursive: true });
  const path = join(config, "mcp_config.json");
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  return path;
}

test("the resident editor and its MCP catalog offer Gemini only while its preview flag is on", async ({ dashboard: page, daemon }) => {
  // The daemon's disposable agy home: two user servers the catalog reads, one in agy's own
  // `serverUrl` spelling.
  writeOperatorAgyServers(daemon, {
    "gemini-global": { command: "gemini-global-mcp" },
    "agy-remote": { serverUrl: "https://mcp.example.com/agy" },
  });

  const harness = (await newProfile(page, daemon)).getByRole("combobox", { name: "Harness" });
  expect(await harnessOptions(harness)).toEqual(["claude", "codex"]);
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("button", { name: "Custom MCP servers" }).click();
  let panel = page.getByRole("region", { name: "Custom MCP servers" });
  await expect(panel.getByRole("region", { name: "Claude Code global MCP servers" })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Gemini (Antigravity) global MCP servers" })).toHaveCount(0);
  await panel.getByRole("button", { name: "New server" }).click();
  await expect(panel.getByRole("form", { name: "New custom MCP server" }).getByRole("checkbox", { name: /Gemini \(Antigravity\)/ })).toHaveCount(0);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");
  const enabled = (await newProfile(page, daemon)).getByRole("combobox", { name: "Harness" });
  expect(await harnessOptions(enabled)).toEqual(["claude", "codex", "gemini"]);
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("button", { name: "Custom MCP servers" }).click();
  panel = page.getByRole("region", { name: "Custom MCP servers" });
  const globals = panel.getByRole("region", { name: "Gemini (Antigravity) global MCP servers" });
  await expect(globals).toContainText("gemini-global");
  await expect(globals).toContainText("agy-remote");
  await panel.getByRole("button", { name: "New server" }).click();
  await expect(panel.getByRole("form", { name: "New custom MCP server" }).getByRole("checkbox", { name: /Gemini \(Antigravity\)/ })).toBeChecked();
  await capture(panel, "gemini-custom-server-form");
});

test("a Gemini resident pins its MCP servers and launches on exactly that set, without the operator's agy servers", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  // A server the operator's agy would load into every session; the resident must not see it.
  const operatorConfig = writeOperatorAgyServers(daemon, { "operator-only": { command: "operator-only-mcp" } });
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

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
  // Pinned exactly: no inherited copy of the operator's agy servers, only the selection below.
  await sources.getByRole("checkbox", { name: "Inherit harness defaults" }).uncheck();
  await sources.getByRole("combobox", { name: "Add an MCP server" }).selectOption({ label: "notes.custom" });
  await sources.getByRole("button", { name: "Add", exact: true }).click();
  // agy compacts nothing itself, so only Mission's own compaction between wakes applies.
  await expect(profile).toContainText("Native backstop: unavailable on this harness");
  // An agy model from the shipped catalog. The profile is on call, so it carries no spend cap;
  // a capped Gemini resident is covered by the next test.
  await profile.getByRole("combobox", { name: "Model", exact: true }).selectOption("gemini-4-carbon-medium");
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

  const launches = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"))
    .filter((record) => record.argv[0] === "acp" && record.argv.includes("--gemini-dir"));
  expect(launches.length).toBeGreaterThan(0);
  const launch = launches.at(-1)!;
  // A private agy dir of the launch's own, whose `config` holds no server file of the operator's.
  const geminiDir = launch.argv[launch.argv.indexOf("--gemini-dir") + 1]!;
  expect(geminiDir.endsWith("agy-gemini-dir")).toBe(true);
  expect(existsSync(join(geminiDir, "config", "mcp_config.json"))).toBe(false);
  expect(readFileSync(operatorConfig, "utf8")).toContain("operator-only");

  const opened = recordsIn<{ params: { mcpServers?: Array<{ name: string }> } }>(
    join(daemon.recordDir, "agy-acp"),
    (file) => file.startsWith("session_new-"),
  ).map((record) => (record.params.mcpServers ?? []).map((server) => server.name).sort());
  expect(opened).toContainEqual(["mission-control", "notes.custom"]);
  expect(opened.flat()).not.toContain("operator-only");
  expect(recordedText(join(daemon.recordDir, "agy"))).not.toContain(SECRET);
  expect(recordedText(join(daemon.recordDir, "agy-acp"))).not.toContain(SECRET);
});

test("a looping Gemini resident keeps a spend cap on a priced agy model and launches with it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  // The toggle reads "on" as soon as it is clicked; the daemon may still be saving the flag, and a
  // refused create writes nothing, so the create is retried until the daemon accepts it.
  let profile: ResidentProfile | null = null;
  await expect.poll(async () => {
    const created = await page.request.post(`${daemon.baseURL}/api/residents/profiles`, { data: { settings: {
      identity: { name: "Gemini Spender" }, instructions: { markdown: "Watch the fleet." },
      execution: { agent: "gemini", model: "claude-sonnet-5-5-medium" }, loop: { enabled: true, spendCapUsd: null },
    } } });
    if (created.ok()) profile = await created.json() as ResidentProfile;
    return created.ok() ? "created" : await created.text();
  }, { timeout: 15_000 }).toBe("created");
  if (!profile) throw new Error("the Gemini profile was not created");
  const { id: profileId } = profile as ResidentProfile;
  await page.goto(`${daemon.baseURL}/#/residents/${profileId}`);
  const editor = page.getByRole("region", { name: "Resident profile Gemini Spender", exact: true });
  const select = editor.getByRole("combobox", { name: "Model", exact: true });
  const cap = editor.getByLabel("Spend per 24 hours (USD)", { exact: true });

  // Claude through agy has no Google rate, so a cap on it could never be measured.
  await cap.fill("20");
  await expect(select.locator("option:checked")).toContainText("spend cap unavailable");
  await expect(cap).toHaveAttribute("aria-invalid", "true");
  await expect(editor.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  // Gemini 4 Neon has a published rate: the cap is kept and the profile saves with it.
  await select.selectOption("gemini-4-neon-high");
  await expect(select.locator("option:checked")).not.toContainText("spend cap unavailable");
  await expect(cap).toHaveValue("20");
  await expect(cap).not.toHaveAttribute("aria-invalid", "true");
  await capture(editor.getByRole("region", { name: "Loop and guardrails", exact: true }), "gemini-spend-cap");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("Revision 2");
  const stored = ((await (await page.request.get(`${daemon.baseURL}/api/residents/profiles`)).json()) as ResidentProfile[])
    .find((p) => p.id === profileId)!;
  expect(stored.settings.execution.model).toBe("gemini-4-neon-high");
  expect(stored.settings.loop.spendCapUsd).toBe(20);

  await editor.getByRole("button", { name: "Launch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await page.getByRole("button", { name: /^Residents - \d+ live$/ }).click();
  const live = page.getByRole("dialog", { name: "Residents" }).getByRole("region", { name: "Live" })
    .getByRole("listitem").filter({ hasText: "Gemini Spender" });
  await expect(live).toBeVisible({ timeout: 60_000 });
  await capture(live, "gemini-spend-cap-live");
});

test("a Gemini resident with MCP defaults launches from the dashboard when ~/.gemini/config/mcp_config.json is empty", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  // An empty 0-byte `~/.gemini/config/mcp_config.json` means no global MCP servers; residents
  // with MCP defaults must still launch cleanly.
  const configDir = join(daemon.home, ".gemini", "config");
  mkdirSync(configDir, { recursive: true });
  const operatorConfig = join(configDir, "mcp_config.json");
  writeFileSync(operatorConfig, "");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  // The Resident MCP catalog reads the empty file without reporting an invalid-JSON error.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("button", { name: "Custom MCP servers" }).click();
  const panel = page.getByRole("region", { name: "Custom MCP servers" });
  const globals = panel.getByRole("region", { name: "Gemini (Antigravity) global MCP servers" });
  await expect(globals).toBeVisible();
  await expect(globals).not.toContainText("is not valid JSON");

  const profile = await newProfile(page, daemon);
  await profile.getByLabel("Name").fill("Gemini Empty MCP");
  await profile.getByLabel("Profile instructions").fill("Check the fleet.");
  await profile.getByRole("combobox", { name: "Harness" }).selectOption("gemini");
  await expect(profile.getByRole("combobox", { name: "Harness" })).toHaveValue("gemini");
  const sources = profile.getByRole("region", { name: "MCP servers" });
  await expect(sources.getByRole("checkbox", { name: "Inherit harness defaults" })).toBeChecked();
  await profile.getByRole("combobox", { name: "Model", exact: true }).selectOption("gemini-4-carbon-medium");
  await profile.getByRole("button", { name: "Save" }).click();

  const saved = page.getByRole("region", { name: "Resident profile Gemini Empty MCP" });
  await expect(saved).toContainText("Revision 1");
  await saved.getByRole("button", { name: "Launch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toContainText("MCP: defaults");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });

  await page.getByRole("button", { name: /^Residents - \d+ live$/ }).click();
  const live = page.getByRole("dialog", { name: "Residents" }).getByRole("region", { name: "Live" })
    .getByRole("listitem").filter({ hasText: "Gemini Empty MCP" });
  await expect(live).toContainText("idle", { timeout: 60_000 });
  await capture(live, "gemini-empty-mcp-live");

  const opened = recordsIn<{ params: { mcpServers?: Array<{ name: string }> } }>(
    join(daemon.recordDir, "agy-acp"),
    (file) => file.startsWith("session_new-"),
  ).map((record) => (record.params.mcpServers ?? []).map((server) => server.name).sort());
  expect(opened).toContainEqual(["mission-control"]);
  expect(readFileSync(operatorConfig, "utf8")).toBe("");
});
