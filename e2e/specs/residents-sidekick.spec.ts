import { mkdirSync } from "node:fs";

import type { Locator } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { settled } from "../fixtures/settle.ts";
import { say } from "../fixtures/voice.ts";
import { openNamesAndRoutingSection } from "../fixtures/voice-settings.ts";
import { expect, test } from "../fixtures/test.ts";

// The built-in Sidekick, the project manager on call: installed by the daemon on a fresh home
// with no feature flag, opened read-only on the built-in Sidekick Persona with empty profile
// instructions, duplicated to edit with that Persona carried over, answering to the reference
// name "Sidekick", and launchable as shipped. No model tokens are spent: every agent binary is the
// fake from `fixtures/fake-agents.ts`.

const BUILTIN = "Sidekick";
const COPY = `${BUILTIN} copy`;
const SEED_OPENING = "You are the project manager on call.";
const PERSONA_ID = "builtin:sidekick";
const PERSONA_LABEL = `${BUILTIN} · built-in`;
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
  await expect(builtinRow).toContainText(`${BUILTIN} · Claude Code · claude-sonnet-5-5`);

  await builtinRow.click();
  const shipped = page.getByRole("region", { name: `Resident profile ${BUILTIN}` });
  await expect(shipped).toContainText("Built-in · revision 1.");
  await expect(shipped).toContainText(
    "This editor is read-only. A running resident can update its own active hours and wake cadence through mission_settings. Duplicate this profile to edit a copy.",
  );
  await expect(shipped.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(shipped.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expect(shipped.getByLabel("Name", { exact: true })).toBeDisabled();
  // The role is the built-in Sidekick Persona; the profile's own instructions ship empty.
  const persona = shipped.getByRole("combobox", { name: "Persona" });
  await expect(persona).toBeDisabled();
  await expect(persona).toHaveValue(PERSONA_ID);
  await expect(persona.locator("option:checked")).toHaveText(PERSONA_LABEL);
  await expect(shipped.locator(".resident-persona-blurb")).toHaveText(/^The project manager on call\./);
  const instructions = shipped.getByLabel("Profile instructions");
  await expect(instructions).toBeDisabled();
  await expect(instructions).toHaveValue("");
  await expect(shipped.getByRole("checkbox", { name: /Control other sessions/ })).toBeChecked();
  // Sidekick ships on call: it wakes only when spoken to, so no loop prompt or guardrails show.
  await expect(shipped.getByRole("radio", { name: /^Wakes only when I talk to it/ })).toBeChecked();
  await expect(shipped.getByRole("radio", { name: /^Wakes only when I talk to it/ })).toBeDisabled();
  await expect(shipped.getByLabel("Spend per 24 hours (USD)", { exact: true })).toHaveCount(0);
  await expect(shipped.getByRole("region", { name: "Compaction" })).toBeVisible();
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

  await openNamesAndRoutingSection(page, "Addressable names", daemon.baseURL);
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
  // The copy starts with the Sidekick Persona and empty instructions of its own to write.
  const draftPersona = draft.getByRole("combobox", { name: "Persona" });
  await expect(draftPersona).toBeEnabled();
  await expect(draftPersona).toHaveValue(PERSONA_ID);
  await expect(draftPersona.getByRole("option", { name: PERSONA_LABEL })).toHaveCount(1);
  // The copy carries Sidekick's mode: on call, and the operator may switch it to a loop.
  await expect(draft.getByRole("radio", { name: /^Wakes only when I talk to it/ })).toBeChecked();
  await expect(draft.getByRole("radio", { name: /^Keeps working on a loop/ })).toBeEnabled();
  const draftInstructions = draft.getByLabel("Profile instructions");
  await expect(draftInstructions).toBeEnabled();
  await expect(draftInstructions).toHaveValue("");
  await draftInstructions.fill("Also watch the release branch.");
  await capture(draft, "04a-copy-persona-and-instructions");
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
  await expect(copy.getByRole("combobox", { name: "Persona" })).toHaveValue(PERSONA_ID);
  await expect(copy.getByLabel("Profile instructions")).toHaveValue("Also watch the release branch.");
  const stored = (await api<Array<{
    name: string;
    builtin?: true;
    settings: { identity: { referenceName?: string }; persona: { personaId: string }; instructions: { markdown: string } };
  }>>(daemon, "/api/residents/profiles")).find((profile) => profile.name === COPY);
  expect(stored?.builtin).toBeUndefined();
  expect(stored?.settings.identity.referenceName).toBe(BUILTIN);
  expect(stored?.settings.persona.personaId).toBe(PERSONA_ID);
  expect(stored?.settings.instructions.markdown).toBe("Also watch the release branch.");
  await capture(copyIdentity, "04b-copy-saved-with-warning");
  await expect(builtinRow).toHaveCount(1);
});

test("a Sidekick copy saves Terra as its primary model when Codex was its fallback", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "resident-model-fallback", true);
  await page.setViewportSize({ width: 1500, height: 1100 });
  await page.goto(`${daemon.baseURL}/#/residents/builtin%3Asidekick`);
  await page.getByRole("region", { name: "Resident profile Sidekick", exact: true })
    .getByRole("button", { name: "Duplicate to edit" }).click();
  const draft = page.getByRole("region", { name: "New resident profile" });
  await expect(draft.getByRole("radio", { name: "All native sources (not pinned)" })).toBeChecked();
  const confirm = page.getByRole("dialog", { name: "Import all native MCP sources" });
  await draft.getByText("Advanced: model fallback", { exact: true }).click();
  await draft.getByRole("checkbox", { name: "Use a fallback" }).check();
  await expect(draft.getByRole("combobox", { name: "Fallback harness" })).toHaveValue("codex");
  await draft.getByRole("combobox", { name: "Fallback model" }).selectOption("gpt-5.6-terra");
  await draft.getByRole("button", { name: "Save", exact: true }).click();

  const copy = page.getByRole("region", { name: `Resident profile ${COPY}`, exact: true });
  await expect(copy).toContainText("Revision 1");
  const execution = copy.getByRole("region", { name: "Harness, model and effort" });
  await expect(execution).toContainText("Codex · GPT-5.6 Terra");
  const harness = execution.getByRole("combobox", { name: "Harness", exact: true });
  const model = execution.getByRole("combobox", { name: "Model", exact: true });
  await harness.selectOption("codex");
  await expectContentClearsBorder(confirm);
  await confirm.getByRole("button", { name: "Import all sources" }).click();
  await model.selectOption("gpt-5.6-terra");
  const save = copy.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(copy).toContainText("Revision 2");
  await expect(copy.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeDisabled();

  await page.reload();
  await expect(copy).toContainText("Revision 2");
  await expect(harness).toHaveValue("codex");
  await expect(model).toHaveValue("gpt-5.6-terra");
  await expect(execution).toContainText("· Off");
  await execution.scrollIntoViewIfNeeded();
  await capture(execution, "terra-primary-after-reload");
});

test("turning off a Sidekick copy's fallback stays off after saving and reloading", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "resident-model-fallback", true);
  const profile = await api<{ id: string }>(daemon, "/api/residents/profiles", {
    settings: {
      identity: { name: COPY },
      persona: { personaId: PERSONA_ID },
      execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5.6-terra" } },
    },
  });
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  const copy = page.getByRole("region", { name: `Resident profile ${COPY}`, exact: true });
  const advanced = copy.getByText("Advanced: model fallback", { exact: true });
  const useFallback = copy.getByRole("checkbox", { name: "Use a fallback" });
  await advanced.click();
  await expect(useFallback).toBeChecked();
  await useFallback.uncheck();
  await copy.getByRole("button", { name: "Save", exact: true }).click();
  await expect(copy).toContainText("Revision 2");
  await page.reload();
  await advanced.click();
  await expect(useFallback).not.toBeChecked();
});

test("an operator Persona that already held the name Sidekick leaves the built-in Sidekick on its Persona", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  // An older build let an operator Persona reserve the name "Sidekick" before the built-in Persona
  // shipped. Creating one now is refused, so seed it while the daemon is down, as an upgrade finds it.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `INSERT INTO personas (id, name, normalized_name, description, guidance_md, runner_id,
         model_id, revision, archived_at, created_at, updated_at)
       VALUES ('my-sidekick', 'Sidekick', 'sidekick', 'My own sidekick.', 'My own role.', NULL, NULL, 1, NULL, 1, 1)`,
    ).run();
  });
  await daemon.restart();

  await page.setViewportSize({ width: 1500, height: 1100 });
  await page.goto(`${daemon.baseURL}/#/residents`);
  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  const builtinRow = rail.getByRole("button").filter({ hasText: BUILTIN }).filter({ hasText: "built-in" });
  await expect(builtinRow).toContainText(`${BUILTIN} · Claude Code · claude-sonnet-5-5`);
  await builtinRow.click();
  const shipped = page.getByRole("region", { name: `Resident profile ${BUILTIN}` });
  const persona = shipped.getByRole("combobox", { name: "Persona" });
  // The daemon resolves the built-in by id, so the editor keeps it selected and names the shadowing.
  await expect(persona).toHaveValue(PERSONA_ID);
  await expect(persona.locator("option:checked")).toHaveText(`${BUILTIN} (Built-in, shadowed by your Persona)`);
  await expect(persona.getByRole("option", { name: "A Persona that no longer exists" })).toHaveCount(0);
  await expect(shipped.locator(".resident-persona-blurb")).toHaveText(/^The project manager on call\./);
  await capture(shipped, "08-shadowed-persona-kept");

  // Duplicate to edit carries the built-in Persona; the operator's own Sidekick is a separate choice.
  await shipped.getByRole("button", { name: "Duplicate to edit" }).click();
  const draft = page.getByRole("region", { name: "New resident profile" });
  const draftPersona = draft.getByRole("combobox", { name: "Persona" });
  await expect(draftPersona).toBeEnabled();
  await expect(draftPersona).toHaveValue(PERSONA_ID);
  await expect(draftPersona.getByRole("option", { name: BUILTIN, exact: true })).toHaveCount(1);
  await draft.getByLabel("Profile instructions").fill("Mine on top.");
  await draft.getByRole("button", { name: "Save" }).click();
  const copy = page.getByRole("region", { name: `Resident profile ${COPY}` });
  await expect(copy).toContainText("Revision 1");
  await expect(copy.getByRole("combobox", { name: "Persona" })).toHaveValue(PERSONA_ID);
  await capture(copy, "09-shadowed-persona-duplicated");
});

test("a custom Project Manager profile stays listed and editable beside Sidekick", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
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
  await openNamesAndRoutingSection(page, "Addressable names", daemon.baseURL);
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
  // The run pinned the Sidekick Persona: the resident band names it beside the revision.
  await expect(page.getByRole("group", { name: `Resident ${BUILTIN}` })).toContainText(`${BUILTIN} · revision 1`);
  // A new Sidekick launch is on call: its band wears the chip and offers Talk to it.
  const band = page.getByRole("group", { name: `Resident ${BUILTIN}` });
  await expect(band.getByLabel("Mode: Wakes only when I talk to it")).toHaveText("on call");
  await expect(band.getByRole("button", { name: "Talk to it" })).toBeVisible();
  const launched = withDaemonDb(daemon, (db) => db.prepare(
    "SELECT persona_snapshot FROM resident_runs WHERE profile_id = 'builtin:sidekick' AND ended_at IS NULL",
  ).get()) as { persona_snapshot: string } | undefined;
  const snapshot = JSON.parse(launched?.persona_snapshot ?? "null") as { personaId: string; name: string; guidanceMarkdown: string } | null;
  expect(snapshot?.personaId).toBe(PERSONA_ID);
  expect(snapshot?.name).toBe(BUILTIN);
  expect(snapshot?.guidanceMarkdown.startsWith(SEED_OPENING)).toBe(true);
  await expect(page.getByText(/what is in the backlog/).first()).toBeVisible({ timeout: 30_000 });
  await capture(detail, "06-sidekick-running");

  const complete = detail.getByRole("button", { name: "Complete" });
  await settled(complete);
  await complete.click();
  const completeDialog = page.getByRole("dialog", { name: "Complete task and close session" });
  await completeDialog.getByRole("button", { name: "Complete & close" }).click();
  await expect(completeDialog).toBeHidden();
});
