import { mkdirSync } from "node:fs";

import type { Locator } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { settled } from "../fixtures/settle.ts";
import { say } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { expect, test } from "../fixtures/test.ts";

// The built-in Sidekick, the project manager on call: installed by the daemon on a fresh home
// with no feature flag, opened read-only, duplicated to edit, answering to the reference name
// "Sidekick", and launchable as shipped. No model tokens are spent: every agent binary is the
// fake from `fixtures/fake-agents.ts`.

const BUILTIN = "Sidekick";
const COPY = `${BUILTIN} copy`;
const SEED_OPENING = "You are the project manager on call.";
const EVIDENCE = artifactsDir("residents-sidekick");

async function capture(target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = target.page();
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/residents-sidekick/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const setFlag = (daemon: DaemonHandle, id: string, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");

const referenceNameOf = (scope: Locator) => scope.getByRole("textbox", { name: "Reference name", exact: true });

test("Sidekick ships out of the box, read-only, answering to Sidekick, and its copy is warned of the shared name", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1500, height: 1100 });
  await page.goto(`${daemon.baseURL}/#/residents`);
  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  // No flag was switched on: Sidekick is listed under Built-in on a fresh install.
  const builtinRow = rail.getByRole("button").filter({ hasText: BUILTIN }).filter({ hasText: "built-in" });
  await expect(builtinRow).toHaveCount(1);
  await expect(builtinRow).toContainText("no Persona · Claude Code · claude-sonnet-5-5");

  await builtinRow.click();
  const shipped = page.getByRole("region", { name: `Resident profile ${BUILTIN}` });
  await expect(shipped).toContainText("Built-in · revision 1. Updated with Mission Control.");
  await expect(shipped).toContainText(`${BUILTIN} ships with Mission Control and is read-only.`);
  await expect(shipped.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(shipped.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expect(shipped.getByLabel("Name")).toBeDisabled();
  const instructions = shipped.getByLabel("Profile instructions");
  await expect(instructions).toBeDisabled();
  await expect(instructions).toHaveValue(new RegExp(SEED_OPENING));
  await expect(instructions).toHaveValue(/use request input first to get authorization/);
  await expect(shipped.getByRole("checkbox", { name: /Control other sessions/ })).toBeChecked();
  await expect(shipped.getByLabel("Spend per 24 hours (USD)", { exact: true })).toHaveValue("40");
  await capture(page.locator("main.residents-page"), "01-sidekick-read-only");

  // The daemon refuses the archive the editor does not offer.
  const archive = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent("builtin:sidekick")}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: 1 }),
  });
  expect(archive.status).toBe(409);
  // And no custom profile can take its name.
  const taken = await fetch(`${daemon.baseURL}/api/residents/profiles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings: { identity: { name: "sidekick" }, instructions: { markdown: "Mine." } } }),
  });
  expect(taken.status).toBe(409);
  expect(await taken.text()).toContain("built-in resident's name");

  // With Voice on, the reference name reads Sidekick, and the addressing preview calls it distinctive.
  await setFlag(daemon, "voice", true);
  const identity = shipped.getByRole("region", { name: "Identity", exact: true });
  await expect(referenceNameOf(identity)).toHaveValue(BUILTIN);
  await expect(referenceNameOf(identity)).toBeDisabled();
  await expect(identity.locator(".voice-meter-good")).toHaveText("Distinctive");
  await capture(identity, "02-sidekick-reference-name");

  await openVoiceTab(page, "Names & routing", daemon.baseURL);
  const roster = page.getByRole("table", { name: "Agents that answer to a spoken name" });
  const row = roster.getByRole("row").filter({ has: page.getByRole("cell", { name: `"${BUILTIN}"`, exact: true }) });
  await expect(row.getByRole("cell")).toHaveText([BUILTIN, "Resident", `"${BUILTIN}"`, "Not running", "Distinct"]);
  await capture(page.getByRole("tabpanel", { name: "Voice" }), "03-sidekick-roster");

  // Duplicate to edit carries every setting, the reference name included, so the copy's field
  // warns that the built-in already answers to it. The warning never blocks the save.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await builtinRow.click();
  await shipped.getByRole("button", { name: "Duplicate to edit" }).click();
  const draft = page.getByRole("region", { name: "New resident profile" });
  await expect(draft.getByLabel("Name", { exact: true })).toHaveValue(COPY);
  await expect(draft.getByLabel("Name", { exact: true })).toBeEnabled();
  const draftIdentity = draft.getByRole("region", { name: "Identity", exact: true });
  await expect(referenceNameOf(draftIdentity)).toHaveValue(BUILTIN);
  await expect(draftIdentity.locator(".voice-meter-bad")).toHaveText(`Sounds like "${BUILTIN}"`);
  await capture(draftIdentity, "04-copy-warned");
  // Save while the warning is still showing: it informs, it never blocks.
  const save = draft.getByRole("button", { name: "Save" });
  await expect(save).toBeEnabled();
  await save.click();
  const copy = page.getByRole("region", { name: `Resident profile ${COPY}` });
  await expect(copy).toContainText("Revision 1");
  await expect(copy.getByRole("button", { name: "Archive" })).toBeVisible();
  const copyIdentity = copy.getByRole("region", { name: "Identity", exact: true });
  await expect(referenceNameOf(copyIdentity)).toHaveValue(BUILTIN);
  await expect(referenceNameOf(copyIdentity)).toBeEnabled();
  await expect(copyIdentity.locator(".voice-meter-bad")).toHaveText(`Sounds like "${BUILTIN}"`);
  const stored = (await api<Array<{ name: string; builtin?: true; settings: { identity: { referenceName?: string } } }>>(
    daemon, "/api/residents/profiles",
  )).find((profile) => profile.name === COPY);
  expect(stored?.builtin).toBeUndefined();
  expect(stored?.settings.identity.referenceName).toBe(BUILTIN);
  await capture(copyIdentity, "04b-copy-saved-with-warning");
  await expect(builtinRow).toHaveCount(1);
});

test("a custom Project Manager profile stays listed and editable beside Sidekick", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Project Manager", description: "My own planning resident" },
    instructions: { markdown: "Plan my week." },
  } });
  await page.goto(`${daemon.baseURL}/#/residents`);
  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  await expect(rail.getByRole("button").filter({ hasText: BUILTIN }).filter({ hasText: "built-in" })).toHaveCount(1);
  const mine = rail.getByRole("button").filter({ hasText: "Project Manager" });
  await expect(mine).toHaveCount(1);
  await expect(mine).not.toContainText("built-in");
  await mine.click();
  const editor = page.getByRole("region", { name: "Resident profile Project Manager" });
  await expect(editor.getByLabel("Profile instructions")).toHaveValue("Plan my week.");
  await expect(editor.getByLabel("Profile instructions")).toBeEnabled();
  await expect(editor.getByRole("button", { name: "Archive" })).toBeVisible();
  await capture(page.locator("main.residents-page"), "07-project-manager-beside-sidekick");
});

test("a launched Sidekick runs on its pinned revision and its reference name reaches it by voice", async ({
  dashboard: page,
  daemon,
  request,
}) => {
  test.setTimeout(180_000);
  await page.goto(`${daemon.baseURL}/#/residents/builtin%3Asidekick`);
  const shipped = page.getByRole("region", { name: `Resident profile ${BUILTIN}` });
  await shipped.getByRole("button", { name: "Launch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog.getByRole("radio").filter({ hasText: BUILTIN })).toHaveAttribute("aria-checked", "true");
  await dialog.getByLabel("Repository").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await capture(dialog, "05-dispatch-sidekick");
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });

  let task: { id: string; kind: string; status: string } | null = null;
  await expect.poll(async () => {
    task = (await api<NonNullable<typeof task>[]>(daemon, "/api/tasks")).find((t) => t.kind === "resident") ?? null;
    return task?.status ?? null;
  }, { timeout: 60_000 }).toBe("running");
  const pinned = withDaemonDb(daemon, (db) => db.prepare(
    "SELECT profile_revision FROM resident_runs WHERE profile_id = 'builtin:sidekick' AND ended_at IS NULL",
  ).get()) as { profile_revision: number } | undefined;
  expect(pinned?.profile_revision).toBe(1);

  // Speak to it by its reference name, with no cancel window, and the message reaches its session.
  await setFlag(daemon, "voice", true);
  expect((await request.put(`${daemon.baseURL}/api/voice/config`, { data: { muted: false, cancelWindow: { enabled: false } } })).ok()).toBe(true);
  await openVoiceTab(page, "Names & routing", daemon.baseURL);
  const roster = page.getByRole("table", { name: "Agents that answer to a spoken name" });
  await expect(roster.getByRole("row").filter({ has: page.getByRole("cell", { name: `"${BUILTIN}"`, exact: true }) }).getByRole("cell"))
    .toHaveText([BUILTIN, "Resident", `"${BUILTIN}"`, "Running", "Distinct"]);
  expect(await (await say(daemon, "Sidekick, what is in the backlog")).json()).toEqual({ accepted: true });
  await expect.poll(async () => {
    const entries = (await (await request.get(`${daemon.baseURL}/api/voice/heard`)).json()).entries as Array<{ outcome: string; matchedName: string | null }>;
    return entries[0] ? [entries[0].outcome, entries[0].matchedName] : null;
  }, { timeout: 30_000 }).toEqual(["sent", BUILTIN]);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Sidekick/ }).first().click();
  const detail = page.locator(".console-detail");
  await expect(page.getByRole("group", { name: `Resident ${BUILTIN}` })).toContainText("revision 1");
  await expect(page.getByText(/what is in the backlog/).first()).toBeVisible({ timeout: 30_000 });
  await capture(detail, "06-sidekick-running");

  const complete = detail.getByRole("button", { name: "Complete" });
  await settled(complete);
  await complete.click();
  const completeDialog = page.getByRole("dialog", { name: "Complete task and close session" });
  await completeDialog.getByRole("button", { name: "Complete & close" }).click();
  await expect(completeDialog).toBeHidden();
});
