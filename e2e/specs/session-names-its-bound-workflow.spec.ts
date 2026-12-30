import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * A dispatched session NAMES the workflow it is armed with, and the bind dialog opens on it.
 *
 * The reported bug: dispatching with "No-Mistakes Review (High Rigor) · v8" selected looked like it
 * attached nothing. The chip on the session read "＋ workflow" - an offer to attach one - and
 * clicking it opened a dialog pre-selected on a completely different workflow. Every server-side
 * fact was correct the whole time; three UI defects stacked into one confident wrong reading:
 *
 *   1. The chip asked whether a RUN existed. Under the `foreman_complete` trigger the run does
 *      not exist until the work is finished, so a correctly armed session looked unarmed for
 *      its entire working life.
 *   2. The dialog's version select defaulted to `publishable[0]` - the catalog's first entry BY
 *      NAME. With one published workflow that is always right, which is how it survived. With
 *      two it offers whichever sorts first.
 *   3. The "already bound to …" notice truncated the version id to 8 characters, turning
 *      `builtin-workflow:no-mistakes-review@8` into "builtin-" - so the one line that could
 *      have corrected the reader named nothing.
 *
 * The second workflow published below is the whole point of this spec, and its name is load
 * bearing: "Aardvark Review" sorts ahead of "No-Mistakes Review", so a catalog-position default
 * lands on it. Against a single-workflow fleet every assertion here passes on the broken build.
 *
 * Only a browser can see this. The routes were right, the summaries were right, and each layer
 * in isolation was exactly what it should be. It is where they MEET, in a rendered chip and a
 * pre-selected option, that the product lied.
 */

const EVIDENCE = artifactsDir("session-bound-workflow");

/**
 * A picture of the surface the report was written about, gated behind `MC_E2E_EVIDENCE`.
 *
 * Taken inside the regression test rather than in a staged capture, because what makes the
 * picture worth anything is that the assertions around it passed on the same run: the chip in
 * the image is the chip `toBeVisible` just matched, over a binding the daemon really created.
 */
async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Off every control first: `Tooltip` portals a bubble under a resting pointer.
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/session-bound-workflow/${name}.png`);
}

/**
 * Print a string this run actually READ off the rendered page.
 *
 * A screenshot is the right artifact for a person and the wrong one for anything that consumes
 * a text log - a reviewer reading run output cannot open a PNG, and a prose retelling of what
 * the PNG showed is exactly the unverifiable claim it was meant to replace. So the values the
 * assertions match are also emitted verbatim: what is printed here came out of the DOM on the
 * same run that passed, and can be compared against the assertions beside it.
 */
function seen(label: string, value: string): void {
  if (!process.env.MC_E2E_EVIDENCE) return;
  console.log(`SEEN  ${label}: ${JSON.stringify(value)}`);
}

/** The accessible name a screen reader announces for a locator. */
async function accessibleName(locator: Locator): Promise<string> {
  return (await locator.getAttribute("aria-label"))
    ?? (await locator.textContent())?.replace(/\s+/g, " ").trim()
    ?? "";
}

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/**
 * The prerequisites No-Mistakes Review's own binding defaults ask for.
 *
 * Its published defaults are Foreman-complete trigger and LIVE delivery, so the dispatch form
 * refuses to submit until Foreman is on and the repository is allowlisted. Setting them here
 * rather than picking a gentler workflow keeps this spec on the exact configuration the report
 * came from - the shipped review workflow, armed the way an operator actually arms it.
 */
async function armWorkflowPrerequisites(daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/foreman/config", { enabled: true }, "PUT");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    repoAllowlist: [daemon.repo],
  }, "PUT");
}

/** The text of a `<select>`'s chosen option. A collapsed select renders no option text, so
 *  Playwright's text matchers cannot see it - this reads the DOM instead. */
function selectedLabel(select: Locator): Promise<string> {
  return select.evaluate(
    (el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? "",
  );
}

async function selectOnlySession(page: Page): Promise<Locator> {
  await page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row")
    .first()
    .click();
  const detail = page.locator(".console-detail");
  await expect(detail.locator(".detail-title-line > h2")).toBeVisible();
  return detail;
}

/**
 * Publish a workflow whose name sorts BEFORE the built-in review workflow.
 *
 * Never bound to anything. It exists only to occupy first place in a name-ordered catalog,
 * which is the position the old default reached for.
 */
async function publishAardvark(daemon: DaemonHandle): Promise<void> {
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Aardvark Review",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 220, y: 0 } },
      ],
      edges: [
        {
          id: "done",
          source: "session",
          sourcePort: "submitted",
          target: "end",
          targetPort: "terminal",
        },
      ],
    },
  });
  await api(daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
}

/** Dispatch one agent with the built-in review workflow explicitly chosen, and settle it. */
async function dispatchWithNoMistakes(page: Page, daemon: DaemonHandle): Promise<string> {
  const before = new Set(
    (await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((s) => s.id),
  );

  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("name the bound workflow");

  const afterWork = dialog.getByRole("combobox", { name: "After work", exact: true });
  // The machine's workflow config lands on its own fetch; until it does the default option
  // reads "loading…" and selecting against it would race.
  await expect.poll(() => selectedLabel(afterWork)).not.toContain("loading");
  // Chosen BY HAND rather than left on the dispatch default, because that is what the report
  // described: the operator picked No-Mistakes Review and got something else.
  // Skipping the sentinels deliberately: the "Dispatch default" option NAMES the default
  // workflow too ("Dispatch default — No-Mistakes Review (High Rigor) · v8"), so matching on label alone
  // selects the sentinel and proves nothing about choosing the workflow by hand.
  const noMistakesId = await afterWork.evaluate((el) => {
    const option = [...(el as HTMLSelectElement).options]
      .filter((o) => !o.value.startsWith("__"))
      .find((o) => o.textContent?.includes("No-Mistakes Review"));
    return option?.value ?? "";
  });
  expect(noMistakesId, "the built-in review workflow is offered by name").toContain(
    "no-mistakes-review",
  );
  await afterWork.selectOption(noMistakesId);

  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const fresh = sessions.find((s) => !before.has(s.id) && s.state !== "exited");
    sessionId = fresh?.id ?? "";
    return fresh?.state ?? "";
  }, { timeout: 60_000 }).toBe("idle");
  return sessionId;
}

/** Dispatch one agent with the after-work Workflow explicitly set to None, and settle it. */
async function dispatchWithoutWorkflow(
  page: Page,
  daemon: DaemonHandle,
  goal: string,
): Promise<string> {
  const before = new Set(
    (await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((s) => s.id),
  );
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  const afterWork = dialog.getByRole("combobox", { name: "After work", exact: true });
  await expect.poll(() => selectedLabel(afterWork)).not.toContain("loading");
  await afterWork.selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const fresh = sessions.find((s) => !before.has(s.id) && s.state !== "exited");
    sessionId = fresh?.id ?? "";
    return fresh?.state ?? "";
  }, { timeout: 60_000 }).toBe("idle");
  return sessionId;
}

// Every test here reads the session through the Console's rail and detail. Console is no
// longer the shipped layout, and these specs use the raw `page` rather than the `dashboard`
// fixture that pins it, so they state the precondition themselves.
test.beforeEach(async ({ daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
});

test("a dispatched session names its armed workflow, and the bind dialog opens on it", async ({
  page,
  daemon,
}) => {
  await armWorkflowPrerequisites(daemon);
  await publishAardvark(daemon);
  await page.goto(daemon.baseURL);

  const sessionId = await dispatchWithNoMistakes(page, daemon);

  // The server-side fact, asserted first so a UI failure below cannot be mistaken for the
  // daemon having armed the wrong thing.
  await expect.poll(async () => {
    const bindings = await api<Array<{ sessionId: string | null; state: string; workflowVersionId: string }>>(
      daemon,
      "/api/workflow-bindings",
    );
    return bindings.find((b) => b.sessionId === sessionId && b.state === "active")
      ?.workflowVersionId ?? "";
  }, { timeout: 30_000 }).toContain("no-mistakes-review");

  const detail = await selectOnlySession(page);
  // 1. The chip names the workflow instead of offering to add one. This is the line the
  //    operator read as "nothing is attached".
  const chip = detail.getByRole("button", { name: /No-Mistakes Review \(High Rigor\) v\d+/ }).first();
  await expect(chip).toBeVisible();
  await expect(detail.getByRole("button", { name: "＋ workflow" })).toHaveCount(0);
  seen("session chip", await accessibleName(chip));
  seen("session chip tooltip", (await chip.getAttribute("title")) ?? "(via Tooltip wrapper)");
  await shoot(page, "detail-names-bound-workflow");

  // 2. The dialog opens on what is actually bound - not on the workflow that merely sorts
  //    first. "Aardvark Review" is published and would win a catalog-position default.
  await chip.click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  await expect(bind).toBeVisible();
  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });
  await expect.poll(() => selectedLabel(published)).toContain("No-Mistakes Review");
  await expect.poll(() => selectedLabel(published)).not.toContain("Aardvark");
  seen("dialog > Published workflow (selected)", await selectedLabel(published));
  seen(
    "dialog > Published workflow (all options)",
    (await published.evaluate((el) =>
      [...(el as HTMLSelectElement).options].map((o) => o.textContent?.trim() ?? "").join(" | "))),
  );

  // 3. The dialog says what it is bound to in words. The truncated id used to read "builtin-",
  //    which is the failure that let a correct binding look like a wrong one.
  await expect(bind.getByText(/Already bound to No-Mistakes Review \(High Rigor\) · v\d+/)).toBeVisible();
  await expect(bind.getByText("builtin-", { exact: false })).toHaveCount(0);

  // 4. The sentence describing the version must not contradict the field beside it. `defaults`
  //    was seeded with the application-wide placeholder - foreman_complete and PREVIEW - and
  //    the effect that resolves it returned early once a binding existed, which is precisely
  //    the state opening on a real binding puts this dialog in. So the sentence claimed
  //    "preview" directly above a Delivery field correctly reading Live. Asserted as an
  //    agreement rather than a fixed string, so it keeps holding if v8's published defaults
  //    ever change, plus the concrete value that makes the agreement meaningful today.
  const delivery = bind.getByRole("combobox", { name: "Delivery", exact: true });
  await expect.poll(() => selectedLabel(delivery)).toBe("Live");
  const hint = bind.getByText(/^This version defaults to /);
  await expect(hint).toBeVisible();
  await expect(hint).toContainText((await selectedLabel(delivery)).toLowerCase());
  await expect(hint).toHaveText(/This version defaults to foreman complete and live\./);
  seen("dialog > bound notice", await accessibleName(bind.getByText(/^Already bound to /)));
  seen("dialog > Delivery (selected)", await selectedLabel(delivery));
  seen("dialog > version hint", await accessibleName(hint));

  await shoot(page, "bind-dialog-opens-on-real-binding");
});

test("a version picked while bindings are still loading is not reverted", async ({
  page,
  daemon,
}) => {
  /*
   * The version select is live for the whole time `GET /api/workflow-bindings` is in flight,
   * and hydration - "open on what this session is actually bound to" - fires when that request
   * settles. A pick inside that window was silently reverted to whatever was bound, which is
   * the same wrong-selection failure the rest of this spec exists to close, in miniature.
   *
   * The other three editable fields already had `overridesTouchedRef` for exactly this
   * async-seed-versus-manual-edit conflict. The version had no equivalent.
   *
   * The race is made deterministic rather than raced: the binding fetch is held open until the
   * pick has happened, then released. Without the guard this fails every run, not one in ten.
   */
  await armWorkflowPrerequisites(daemon);
  await publishAardvark(daemon);
  await page.goto(daemon.baseURL);
  await dispatchWithNoMistakes(page, daemon);

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/workflow-bindings", async (route) => {
    // The GET only. The dialog's writes go to this same path and must not be held.
    if (route.request().method() === "GET") await held;
    await route.continue();
  });

  const detail = await selectOnlySession(page);
  await detail.getByRole("button", { name: /No-Mistakes Review \(High Rigor\) v\d+/ }).first().click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  await expect(bind).toBeVisible();

  // Picked while the fetch is still out, which is the whole point.
  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });
  await published.selectOption({ label: "Aardvark Review · v1" });
  await expect.poll(() => selectedLabel(published)).toContain("Aardvark");

  release();

  // The conflict notice is the deterministic proof the bindings landed AND that the pick
  // survived them: it only renders once this session's active binding is known and is a
  // DIFFERENT version from the one selected. Waiting on it removes any need to sleep.
  await expect(bind.getByText(/already bound to No-Mistakes Review \(High Rigor\) · v\d+/i)).toBeVisible();
  seen("dialog > selection after the fetch settled", await selectedLabel(published));
  await expect.poll(() => selectedLabel(published)).toContain("Aardvark");
  await expect.poll(() => selectedLabel(published)).not.toContain("No-Mistakes");
});

test("choosing a different workflow archives the old binding and arms the selected version", async ({
  page,
  daemon,
}) => {
  await armWorkflowPrerequisites(daemon);
  await publishAardvark(daemon);
  await page.goto(daemon.baseURL);
  const sessionId = await dispatchWithNoMistakes(page, daemon);
  const detail = await selectOnlySession(page);
  await detail.getByRole("button", { name: /No-Mistakes Review \(High Rigor\) v\d+/ }).first().click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });
  await expect.poll(() => selectedLabel(published)).toContain("No-Mistakes Review");
  await published.selectOption({ label: "Aardvark Review · v1" });
  const selectedVersionId = await published.inputValue();
  await expect(bind.getByText(/already bound to No-Mistakes Review/i)).toBeVisible();
  await expect(bind.getByText(/Switching archives that binding and cancels any active run/)).toBeVisible();
  await shoot(page, "switch-workflow-ready");
  const switchButton = bind.getByRole("button", { name: "Switch workflow" });
  await switchButton.scrollIntoViewIfNeeded();
  await shoot(page, "switch-workflow-action");
  await switchButton.click();
  await expect(bind).toBeHidden();

  await expect.poll(async () => {
    const bindings = await api<Array<{
      id: string; sessionId: string | null; state: string; workflowVersionId: string;
    }>>(daemon, "/api/workflow-bindings");
    return bindings.find((binding) => binding.sessionId === sessionId && binding.state === "active")
      ?.workflowVersionId ?? "";
  }).toBe(selectedVersionId);
  seen("selected workflow version", selectedVersionId);
  await expect(detail.getByRole("button", { name: /Aardvark Review v1/ }).first()).toBeVisible();
  await shoot(page, "switched-workflow");
});

test("Switch and submit archives the old workflow and submits the selected one", async ({
  page,
  daemon,
}) => {
  await armWorkflowPrerequisites(daemon);
  await publishAardvark(daemon);
  await page.goto(daemon.baseURL);
  const sessionId = await dispatchWithNoMistakes(page, daemon);
  const detail = await selectOnlySession(page);
  await detail.getByRole("button", { name: /No-Mistakes Review \(High Rigor\) v\d+/ }).first().click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });
  await expect.poll(() => selectedLabel(published)).toContain("No-Mistakes Review");
  await published.selectOption({ label: "Aardvark Review · v1" });
  const selectedVersionId = await published.inputValue();
  await expect(bind.getByText(/already bound to No-Mistakes Review/i)).toBeVisible();
  const oldBinding = (await api<Array<{ id: string; sessionId: string | null; state: string }>>(
    daemon, "/api/workflow-bindings",
  )).find((binding) => binding.sessionId === sessionId && binding.state === "active");
  expect(oldBinding).toBeDefined();

  const submitted = page.waitForResponse((response) => response.request().method() === "POST"
    && /\/api\/workflow-bindings\/[^/]+\/submit$/.test(new URL(response.url()).pathname));
  await bind.getByRole("button", { name: "Switch and submit" }).click();
  const response = await submitted;
  expect(response.status()).toBe(202);
  const accepted = await response.json() as { run: { id: string; bindingId: string } };
  await expect(bind).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/runs/${accepted.run.id}$`));

  const bindings = await api<Array<{
    id: string; sessionId: string | null; state: string; workflowVersionId: string;
  }>>(daemon, "/api/workflow-bindings");
  const active = bindings.find((binding) => binding.sessionId === sessionId && binding.state === "active");
  expect(active?.workflowVersionId).toBe(selectedVersionId);
  expect(active?.id).toBe(accepted.run.bindingId);
  expect(bindings.find((binding) => binding.id === oldBinding!.id)).toBeUndefined();
  const run = await api<{ run: { bindingId: string }; submissions: Array<{ id: string }> }>(
    daemon, `/api/workflow-runs/${accepted.run.id}`,
  );
  expect(run.run.bindingId).toBe(active?.id);
  expect(run.submissions.length).toBeGreaterThan(0);
  await shoot(page, "switched-and-submitted-workflow");
});

test("switching to an unbound session clears the previous session's workflow", async ({
  page,
  daemon,
}) => {
  /*
   * Hydration answers "what is this session bound to". For an unbound session the answer is
   * nothing, and it used to say nothing at all instead - it only assigned when a binding was
   * FOUND, so the previous session's answer stayed on screen.
   *
   * Reached from a caller that pins no session (the Runs page CTA, the palette, the Line's
   * Review drawer all pass `{}`): settle on a bound session, switch to an unbound one, and the
   * Published workflow select still named the first session's workflow - with no existing or
   * conflict notice to flag it, because the new session genuinely has nothing to conflict with.
   * Binding from there attaches a workflow the operator never chose for that conversation.
   */
  await armWorkflowPrerequisites(daemon);
  await publishAardvark(daemon);
  await page.goto(daemon.baseURL);

  const boundSession = await dispatchWithNoMistakes(page, daemon);
  const unboundSession = await dispatchWithoutWorkflow(page, daemon, "no workflow here");
  expect(unboundSession).not.toBe(boundSession);

  // The Runs page CTA is one of the callers that pins no session, which is what makes the
  // Session select live and this whole sequence reachable.
  await page.goto(`${daemon.baseURL}/#/runs`);
  await page.getByRole("button", { name: "Bind to a session…" }).click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  await expect(bind).toBeVisible();

  const sessionSelect = bind.getByRole("combobox", { name: "Session", exact: true });
  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });

  // Land on the BOUND session first and let hydration fill the version in.
  await sessionSelect.selectOption(boundSession);
  await expect.poll(() => selectedLabel(published)).toContain("No-Mistakes Review");
  seen("dialog > version on the bound session", await selectedLabel(published));

  // The hint that describes what is selected, which the next step has to take with it.
  await expect(bind.getByText(/^This version defaults to /)).toBeVisible();

  // Now the unbound one. Its answer is nothing, and nothing is what it has to show.
  await sessionSelect.selectOption(unboundSession);
  await expect.poll(() => selectedLabel(published)).toBe("Choose a published version");
  seen("dialog > version after switching to an unbound session", await selectedLabel(published));
  await expect(bind.getByText(/^Already bound to /)).toHaveCount(0);
  // The sentence must not outlive its subject. It described the previous session's workflow and
  // kept rendering over an empty selection, which is the same contradiction between a hint and
  // the field beside it that this dialog was changed to end.
  await expect(bind.getByText(/^This version defaults to /)).toHaveCount(0);

  // The other route to an empty selection: chosen by hand rather than by hydration. A reset
  // wired to the session switch alone would fix the reported case and leave this one.
  await sessionSelect.selectOption(boundSession);
  await expect.poll(() => selectedLabel(published)).toContain("No-Mistakes Review");
  await expect(bind.getByText(/^This version defaults to /)).toBeVisible();
  await published.selectOption("");
  await expect.poll(() => selectedLabel(published)).toBe("Choose a published version");
  await expect(bind.getByText(/^This version defaults to /)).toHaveCount(0);
  // Nor a conflict. Clearing the select is "no opinion", and the binding comparison read the
  // empty string as a DIFFERENT version - so the dialog told the operator to archive the
  // binding before "selecting another version" when they had selected none, pointing at a
  // remedy for a problem they did not have.
  await expect(bind.getByText(/Archive that binding/)).toHaveCount(0);
  await expect(bind.getByText(/already bound to/i)).toHaveCount(0);
});

test("a session bound to a superseded version still gets its defaults hint", async ({
  page,
  daemon,
}) => {
  /*
   * `selectedWorkflowId` keyed off `currentVersionId` equality, which only holds while a
   * version is the newest. Hydration makes the other case reachable by design - it selects
   * whatever the session is actually bound to - so a session on `@8` after `@10` ships resolved
   * to no workflow at all, the detail fetch never fired, and "This version defaults to …"
   * silently never rendered. The select is perfectly happy to display that version; only the
   * lookup beside it disagreed about which versions it recognises.
   *
   * The built-in ships ten versions, so `@8` is a real published version to bind rather than
   * a fixture invented for this test.
   */
  await armWorkflowPrerequisites(daemon);
  await page.goto(daemon.baseURL);
  const sessionId = await dispatchWithoutWorkflow(page, daemon, "bound to a superseded version");

  const supersededVersion = "builtin-workflow:no-mistakes-review@8";
  await api(daemon, "/api/workflow-bindings", {
    workflowVersionId: supersededVersion,
    sessionId,
    triggerMode: "manual",
    deliveryMode: "preview",
  });

  await page.reload();
  const detail = await selectOnlySession(page);
  await detail.getByRole("button", { name: /No-Mistakes Review \(High Rigor\) v8/ }).first().click();
  const bind = page.getByRole("dialog", { name: "Bind workflow" });
  await expect(bind).toBeVisible();

  const published = bind.getByRole("combobox", { name: "Published workflow", exact: true });
  await expect.poll(() => selectedLabel(published)).toBe("No-Mistakes Review (High Rigor) · v8");

  // The hint the broken lookup silently withheld. Its presence is the assertion; the exact
  // words belong to v8's own published defaults, which this test does not get to choose.
  const hint = bind.getByText(/^This version defaults to /);
  await expect(hint).toBeVisible();
  seen("dialog > superseded version selected", await selectedLabel(published));
  seen("dialog > superseded version hint", await accessibleName(hint));
});

test("a session with no workflow still offers to attach one", async ({ page, daemon }) => {
  // The other half, which would rot silently: naming the binding must not turn the chip into a
  // permanent label on sessions that genuinely have nothing armed.
  await page.goto(daemon.baseURL);

  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("no workflow at all");
  const afterWork = dialog.getByRole("combobox", { name: "After work", exact: true });
  await expect.poll(() => selectedLabel(afterWork)).not.toContain("loading");
  await afterWork.selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  const detail = await selectOnlySession(page);
  const offer = detail.getByRole("button", { name: "＋ workflow" }).first();
  await expect(offer).toBeVisible({ timeout: 60_000 });
  seen("session chip (nothing bound)", await accessibleName(offer));
  await shoot(page, "detail-unbound-still-offers");
});
