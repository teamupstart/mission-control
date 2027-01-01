import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * The after-work handoff on a Recurring Mission, driven through the browser.
 *
 * The fixture that matters: a published Workflow is made the machine's DISPATCH DEFAULT
 * before anything else runs. Without one configured, a mission that files no Workflow
 * proves nothing - `resolveTaskWorkflowId` answers null either way.
 *
 * No agent is dispatched and no occurrence is fired, so nothing here spends model tokens.
 * Every control is reached by role and accessible name.
 */

const EVIDENCE = artifactsDir("mission-after-work-workflow");

/** A viewport frame, scrolled so `scrollTo` is actually in it. */
async function shoot(page: Page, name: string, scrollTo?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // `Tooltip` portals a bubble over whatever is being photographed once anything is hovered.
  await page.mouse.move(0, 0);
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/mission-after-work-workflow/${name}.png`);
}

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  init?: { method: string; body?: unknown },
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: init?.method ?? "GET",
    headers: { "content-type": "application/json" },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${path} answered ${response.status} with non-JSON: ${text.slice(0, 160)}`);
  }
}

interface StoredSchedule {
  id: string;
  name: string;
  template: { workflowId?: string | null } | null;
}

const WORKFLOW_NAME = "Nightly review";

/**
 * A published Workflow, made the machine's DISPATCH DEFAULT.
 *
 * The default is the point. Without one configured, a mission that files a task with no
 * Workflow proves nothing - `resolveTaskWorkflowId` would answer null either way, and the
 * regression this spec exists for would sail through it.
 */
async function publishDefaultWorkflow(daemon: DaemonHandle): Promise<string> {
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    method: "POST",
    body: { name: "Nightly reviewer", guidanceMarkdown: "# Nightly reviewer\n\nRead the diff." },
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    method: "POST",
    body: {
      name: WORKFLOW_NAME,
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
          { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
        ],
        edges: [
          {
            id: "submit",
            source: "session",
            sourcePort: "submitted",
            target: "reviewer",
            targetPort: "activate",
          },
          { id: "pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
          {
            id: "fail",
            source: "reviewer",
            sourcePort: "fail",
            target: "session",
            targetPort: "return_for_changes",
          },
        ],
      },
    },
  });
  await api(daemon, `/api/workflows/${workflow.workflow.id}/publish`, {
    method: "POST",
    body: { expectedDraftRevision: 1 },
  });
  await api(daemon, "/api/workflows/config", {
    method: "PUT",
    body: { liveEnabled: false, repoAllowlist: [], kindWorkflowDefaults: { ship: workflow.workflow.id } },
  });
  return workflow.workflow.id;
}

/** A mission saved WITHOUT the field, which is what an older caller sends. */
async function seedMission(daemon: DaemonHandle, name: string, kind = "ship", workflowId?: string): Promise<StoredSchedule> {
  return api<StoredSchedule>(daemon, "/api/schedules", {
    method: "POST",
    body: {
      name,
      expression: "0 3 * * *",
      timezone: "UTC",
      overlapPolicy: "skip-active",
      missedPolicy: "coalesce-latest",
      template: {
        title: `${name} task`,
        intent: `Whatever ${name} is for.`,
        repoRoot: daemon.repo,
        kind,
        ...(workflowId === undefined ? {} : { workflowId }),
      },
    },
  });
}

function storedWorkflowId(
  daemon: DaemonHandle,
  id: string,
): Promise<string | null | undefined> {
  return api<StoredSchedule[]>(daemon, "/api/schedules").then(
    (all) => all.find((s) => s.id === id)?.template?.workflowId,
  );
}

const AFTER_WORK = "After work";

test("a mission's after-work Workflow is chosen in the editor and shown on its detail", async ({
  dashboard,
  daemon,
}) => {
  const workflowId = await publishDefaultWorkflow(daemon);
  const mission = await seedMission(daemon, "Nightly sweep");
  // With a dispatch default armed: a request that never mentioned the field must not
  // inherit it.
  expect(await storedWorkflowId(daemon, mission.id)).toBe(null);

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Nightly sweep", exact: false }).first().click();

  await dashboard.getByText(/^Configuration/).first().click();
  await expect(dashboard.getByText(/None - each run finishes without a Workflow/)).toBeVisible();
  await shoot(
    dashboard,
    "01-detail-none",
    dashboard.getByText(/None - each run finishes without a Workflow/),
  );

  await dashboard.getByRole("button", { name: "Edit" }).first().click();
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await expect(afterWork).toBeVisible();
  await expect(afterWork).toHaveValue("");
  await expect(afterWork.getByRole("option", { name: /Dispatch default/ })).toHaveCount(0);
  await shoot(dashboard, "02-editor-none", afterWork);

  await afterWork.selectOption({ label: `${WORKFLOW_NAME} · v1` });
  await dashboard.getByRole("button", { name: "Save & enable" }).click();

  await expect
    .poll(async () => storedWorkflowId(daemon, mission.id), {
      message: "choosing an after-work Workflow should reach the daemon",
    })
    .toBe(workflowId);

  await dashboard.getByText(/^Configuration/).first().click();
  await expect(dashboard.getByText(`${WORKFLOW_NAME} · v1`).first()).toBeVisible();
  await shoot(dashboard, "03-detail-armed", dashboard.getByText(`${WORKFLOW_NAME} · v1`).first());
});

test("a Workflow that doesn't exist is refused beside After work, and the mission keeps its own", async ({ dashboard, daemon }) => {
  const workflowId = await publishDefaultWorkflow(daemon);
  const mission = await seedMission(daemon, "Nightly sweep");
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Nightly sweep", exact: false }).first().click();
  await dashboard.getByRole("button", { name: "Edit" }).first().click();
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await afterWork.selectOption({ label: `${WORKFLOW_NAME} · v1` });

  // The picker only offers Workflows there are, so the id is changed on its way to the daemon.
  await dashboard.route("**/api/schedules/**", (route) => {
    const body = route.request().postData();
    return body?.includes(workflowId) ? route.continue({ postData: body.replaceAll(workflowId, "v2-gone") }) : route.continue();
  });
  await dashboard.getByRole("button", { name: "Save & enable" }).click();
  const refusal = dashboard.getByText("There is no workflow with this id. Choose one from the Library, or None.", { exact: true });
  await expect(refusal).toBeVisible();
  await shoot(dashboard, "04-unknown-workflow", refusal);
  expect(await storedWorkflowId(daemon, mission.id)).toBe(null);

  await dashboard.unroute("**/api/schedules/**");
  await dashboard.getByRole("button", { name: "Save & enable" }).click();
  await expect.poll(() => storedWorkflowId(daemon, mission.id)).toBe(workflowId);
});

test("a new mission offers the published Workflows and rests on none of them", async ({
  dashboard,
  daemon,
}) => {
  await publishDefaultWorkflow(daemon);

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Create mission" }).click();

  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await expect(afterWork).toBeVisible();
  await expect(afterWork).toHaveValue("");
  await expect(afterWork.getByRole("option", { name: `${WORKFLOW_NAME} · v1` })).toHaveCount(1);
  await shoot(dashboard, "04-new-mission-default", afterWork);

  await afterWork.selectOption({ label: `${WORKFLOW_NAME} · v1` });
  await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("scout");
  await expect(dashboard.getByText(/A scout has no diff to review/)).toBeVisible();
  await expect(afterWork).toBeDisabled();
  await expect(afterWork).toHaveValue("");
  await shoot(dashboard, "05-scout-stands-down", afterWork);

  await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("ship");
  await expect(afterWork).toBeEnabled();
  await expect(afterWork).not.toHaveValue("");
});

test("a mission can be saved with no Workflow selected, and the daemon stores none", async ({
  dashboard,
  daemon,
}) => {
  await publishDefaultWorkflow(daemon);

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Create mission" }).click();

  await dashboard.getByPlaceholder("e.g. Dependency audit").fill("Quiet sweep");
  await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  // `RepoCombobox` portals its listbox over the fields below it; close it before reaching them.
  await dashboard.keyboard.press("Escape");
  await dashboard
    .getByPlaceholder("e.g. Run dependency audit and update unsafe packages")
    .fill("Quiet sweep task");
  await dashboard
    .getByPlaceholder("What should the agent do each run?")
    .fill("Sweep, and hand off to nobody.");

  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await expect(afterWork).toHaveValue("");

  // Save PAUSED so no clock starts; this asserts the write and nothing else.
  await dashboard.getByRole("button", { name: "Save paused" }).click();

  await expect
    .poll(
      async () => {
        const all = await api<StoredSchedule[]>(daemon, "/api/schedules");
        const saved = all.find((s) => s.name === "Quiet sweep");
        return saved ? saved.template?.workflowId ?? null : "not-saved";
      },
      { message: "saving with None selected should store no Workflow" },
    )
    .toBe(null);

  await shoot(dashboard, "06-saved-with-none", dashboard.getByText("Quiet sweep").first());
});


for (const [kind, workflowId] of [
  ["bugfix", "builtin-workflow:bug-fix-review"],
  ["plan", "builtin-workflow:plan-validation"],
  ["document", "builtin-workflow:documentation-review"],
] as const) {
  for (const optOut of [false, true]) {
    test(`selecting ${kind} on a mission persists ${optOut ? "explicit None" : "its default review"}`, async ({ dashboard, daemon }) => {
      await dashboard.getByRole("button", { name: "Recurring missions" }).click();
      await dashboard.getByRole("button", { name: "Create mission" }).click();
      const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
      await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption(kind);
      await expect(afterWork).toBeEnabled();
      await expect(afterWork).toHaveValue(workflowId);
      if (!optOut) await shoot(dashboard, `${kind}-review-default`, afterWork);
      if (optOut) await afterWork.selectOption("");
      const missionName = `${kind} ${optOut ? "without review" : "with default review"}`;
      await dashboard.getByPlaceholder("e.g. Dependency audit").fill(missionName);
      await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
      await dashboard.keyboard.press("Escape");
      await dashboard.getByPlaceholder("e.g. Run dependency audit and update unsafe packages").fill("Review optional");
      await dashboard.getByPlaceholder("What should the agent do each run?").fill("Do the requested work");
      await dashboard.getByRole("button", { name: "Save paused" }).click();
      await expect.poll(async () => {
        const all = await api<StoredSchedule[]>(daemon, "/api/schedules");
        const saved = all.find((entry) => entry.name === missionName);
        return saved ? saved.template?.workflowId ?? null : "not-saved";
      }).toBe(optOut ? null : workflowId);
    });
  }
}

for (const kind of ["bugfix", "plan", "document"] as const) {
  test(`returning from ${kind} restores the mission's prior workflow choice`, async ({ dashboard, daemon }) => {
    const customWorkflowId = await publishDefaultWorkflow(daemon);
    await dashboard.getByRole("button", { name: "Recurring missions" }).click();
    await dashboard.getByRole("button", { name: "Create mission" }).click();
    const kindSelect = dashboard.getByRole("combobox", { name: "Task kind" });
    const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });

    await kindSelect.selectOption(kind);
    await expect(afterWork).not.toHaveValue("");
    await kindSelect.selectOption("ship");
    await expect(afterWork).toHaveValue("");

    await afterWork.selectOption(customWorkflowId);
    await kindSelect.selectOption(kind);
    await kindSelect.selectOption(kind === "bugfix" ? "plan" : "bugfix");
    await kindSelect.selectOption("scout");
    await expect(afterWork).toBeDisabled();
    await kindSelect.selectOption("ship");
    await expect(afterWork).toHaveValue(customWorkflowId);

    await kindSelect.selectOption(kind);
    await afterWork.selectOption("");
    await kindSelect.selectOption("ship");
    await expect(afterWork).toHaveValue("");
    await shoot(dashboard, `${kind}-return-to-ship`, afterWork);

    await dashboard.getByPlaceholder("e.g. Dependency audit").fill(`${kind} returned to ship`);
    await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await dashboard.keyboard.press("Escape");
    await dashboard.getByPlaceholder("e.g. Run dependency audit and update unsafe packages").fill("Ship after changing kind");
    await dashboard.getByPlaceholder("What should the agent do each run?").fill("Do the requested work");
    await dashboard.getByRole("button", { name: "Save paused" }).click();
    await expect.poll(async () => {
      const all = await api<Array<StoredSchedule & { template: { kind: string; workflowId: string | null } }>>(daemon, "/api/schedules");
      const saved = all.find((entry) => entry.name === `${kind} returned to ship`);
      return saved?.template;
    }).toMatchObject({ kind: "ship", workflowId: null });
  });
}

for (const [kind, workflowId] of [
  ["bugfix", "builtin-workflow:bug-fix-review"],
  ["plan", "builtin-workflow:plan-validation"],
] as const) {
  test(`editing a saved ${kind} mission clears its default when switching to ship`, async ({ dashboard, daemon }) => {
    const mission = await seedMission(daemon, `Saved ${kind} mission`, kind, workflowId);
    await dashboard.getByRole("button", { name: "Recurring missions" }).click();
    await dashboard.getByRole("button", { name: `Saved ${kind} mission`, exact: false }).first().click();
    await dashboard.getByRole("button", { name: "Edit" }).first().click();
    const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
    await expect(afterWork).toHaveValue(workflowId);
    await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("ship");
    await expect(afterWork).toHaveValue("");
    await dashboard.getByRole("button", { name: "Save paused" }).click();
    await expect.poll(() => storedWorkflowId(daemon, mission.id)).toBe(null);
  });
}

/**
 * Settings -> Tasks After work rows reach the mission editor's kind switch.
 *
 * The rows are set to an operator's choices that differ from every built-in, so an editor that
 * ignored the fetched config and armed the built-ins would fail each assertion. Ship's row is
 * set too, and must NOT be preselected: a mission's Ship has always rested on None.
 */
const GENERAL_REVIEW = "builtin-workflow:general-review";

async function configureRows(daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/workflows/config", {
    method: "PUT",
    body: {
      liveEnabled: false,
      repoAllowlist: [],
      kindWorkflowDefaults: { ship: GENERAL_REVIEW, bugfix: GENERAL_REVIEW, plan: null },
    },
  });
}

/** Resolves once the editor's own read of the After work defaults has landed. */
function editorConfigRead(page: Page): Promise<unknown> {
  return page.waitForResponse((response) =>
    response.url().endsWith("/api/workflows/config") && response.request().method() === "GET");
}

test("a mission's kind switch preselects that kind's Dispatch default row, never Ship's", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const configRead = editorConfigRead(dashboard);
  await dashboard.getByRole("button", { name: "Create mission" }).click();
  await configRead;
  const kindSelect = dashboard.getByRole("combobox", { name: "Task kind" });
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });

  await kindSelect.selectOption("bugfix");
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
  await shoot(dashboard, "bugfix-configured-row", afterWork);
  await kindSelect.selectOption("plan");
  await expect(afterWork).toHaveValue("");
  await kindSelect.selectOption("ship");
  await expect(afterWork).toHaveValue("");

  await kindSelect.selectOption("bugfix");
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
  await dashboard.getByPlaceholder("e.g. Dependency audit").fill("bugfix on the configured row");
  await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dashboard.getByPlaceholder("e.g. Run dependency audit and update unsafe packages").fill("Fix on the row");
  await dashboard.getByPlaceholder("What should the agent do each run?").fill("Do the requested work");
  await dashboard.getByRole("button", { name: "Save paused" }).click();
  await expect.poll(async () => {
    const all = await api<Array<StoredSchedule & { template: { kind: string; workflowId: string | null } }>>(daemon, "/api/schedules");
    return all.find((entry) => entry.name === "bugfix on the configured row")?.template;
  }).toMatchObject({ kind: "bugfix", workflowId: GENERAL_REVIEW });
});

test("editing a saved mission on its configured row clears it when switching to ship", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  const mission = await seedMission(daemon, "Saved configured bugfix", "bugfix", GENERAL_REVIEW);
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Saved configured bugfix", exact: false }).first().click();
  const configRead = editorConfigRead(dashboard);
  await dashboard.getByRole("button", { name: "Edit" }).first().click();
  await configRead;
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);

  // The stored Workflow IS the bugfix row, so it counts as the kind's default and Ship
  // returns to None - read against the Settings row, not the built-in Bug Fix Review.
  await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("ship");
  await expect(afterWork).toHaveValue("");
  await dashboard.getByRole("button", { name: "Save paused" }).click();
  await expect.poll(() => storedWorkflowId(daemon, mission.id)).toBe(null);
});

test("a mission kind picked before the Settings rows load is corrected to the configured row", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dashboard.route("**/api/workflows/config", async (route) => {
    if (route.request().method() === "GET") await gate;
    await route.continue();
  });
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Create mission" }).click();
  const kindSelect = dashboard.getByRole("combobox", { name: "Task kind" });
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });

  await kindSelect.selectOption("bugfix");
  await expect(afterWork).toHaveValue("builtin-workflow:bug-fix-review");
  await shoot(dashboard, "mission-guess-while-rows-load", afterWork);
  const read = editorConfigRead(dashboard);
  release();
  await read;
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
  await shoot(dashboard, "mission-corrected-to-configured-row", afterWork);
});

test("a mission's Workflow chosen by hand after a kind switch survives a switch to ship", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const configRead = editorConfigRead(dashboard);
  await dashboard.getByRole("button", { name: "Create mission" }).click();
  await configRead;
  const kindSelect = dashboard.getByRole("combobox", { name: "Task kind" });
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });

  await kindSelect.selectOption("bugfix");
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
  // Two edits by hand, the second landing back on the row's own Workflow: still a choice.
  await afterWork.selectOption("builtin-workflow:bug-fix-review");
  await afterWork.selectOption(GENERAL_REVIEW);
  await kindSelect.selectOption("ship");
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
});

test("a mission saved while the Settings rows load stores the configured row, not the guess", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dashboard.route("**/api/workflows/config", async (route) => {
    if (route.request().method() === "GET") await gate;
    await route.continue();
  });
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Create mission" }).click();
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });

  await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("bugfix");
  await expect(afterWork).toHaveValue("builtin-workflow:bug-fix-review");
  await dashboard.getByPlaceholder("e.g. Dependency audit").fill("bugfix saved before the rows");
  await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dashboard.getByPlaceholder("e.g. Run dependency audit and update unsafe packages").fill("Fix early");
  await dashboard.getByPlaceholder("What should the agent do each run?").fill("Do the requested work");
  await dashboard.getByRole("button", { name: "Save paused" }).click();
  release();
  await expect.poll(async () => {
    const all = await api<Array<StoredSchedule & { template: { kind: string; workflowId: string | null } }>>(daemon, "/api/schedules");
    return all.find((entry) => entry.name === "bugfix saved before the rows")?.template;
  }).toMatchObject({ kind: "bugfix", workflowId: GENERAL_REVIEW });
});

test("a saved mission switched to ship before the rows load still counts as on its kind's row", async ({
  dashboard,
  daemon,
}) => {
  await configureRows(daemon);
  const mission = await seedMission(daemon, "Early ship switch", "bugfix", GENERAL_REVIEW);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dashboard.route("**/api/workflows/config", async (route) => {
    if (route.request().method() === "GET") await gate;
    await route.continue();
  });
  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  await dashboard.getByRole("button", { name: "Early ship switch", exact: false }).first().click();
  await dashboard.getByRole("button", { name: "Edit" }).first().click();
  const afterWork = dashboard.getByRole("combobox", { name: AFTER_WORK });
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);

  // Against the built-ins General Review is not bugfix's default, so the switch keeps it...
  await dashboard.getByRole("combobox", { name: "Task kind" }).selectOption("ship");
  await expect(afterWork).toHaveValue(GENERAL_REVIEW);
  // ...until the rows show it IS the bugfix row, and Ship returns to None.
  release();
  await expect(afterWork).toHaveValue("");
  await dashboard.getByRole("button", { name: "Save paused" }).click();
  await expect.poll(() => storedWorkflowId(daemon, mission.id)).toBe(null);
});
