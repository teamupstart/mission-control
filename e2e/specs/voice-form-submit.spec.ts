import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { dispatchForm, VoiceFormExchange, VOICE_FORM_CLAIM_HEADER, VOICE_FORM_OPERATION_HEADER, type FormExchange } from "../../src/shared/voice-form-targets.ts";
import type { VoiceFormCheck } from "../../src/shared/voice.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { attachTrail, recordTrail, withState, type Trail } from "../fixtures/failure-trail.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { activityListener, formTurns, offered, releaseTurn } from "../fixtures/voice-form.ts";
import { beListener, sayAccepted } from "../fixtures/voice.ts";
import { setupCards } from "../fixtures/voice-cards.ts";

let trail: Trail;
const trailPaths = new Map<string, ReadonlySet<string> | null>([
  ["/api/voice/forms", new Set(VoiceFormExchange.options.map(option => option.shape.kind.value))],
  ["/api/tasks", null],
]);

test.beforeEach(async ({ dashboard: page, daemon }) => {
  trail = recordTrail(page, trailPaths);
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "voice-form-fill", enabled: true },
  })).ok()).toBe(true);
});

// Stop is lost or never reached when the dialog is not in the state the spec expects. Record
// what the dialog showed, not what it said.
test.afterEach(async ({ dashboard: page }, testInfo) => {
  await attachTrail(testInfo, "voice-form-trail", trail, () => page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const stop = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(button => (button.getAttribute("aria-label") ?? button.textContent) === "Stop voice submission");
    const box = stop?.getBoundingClientRect();
    return {
      dialogOpen: !!dialog,
      stop: stop ? { disabled: stop.disabled, top: box!.top, bottom: box!.bottom, viewportHeight: innerHeight } : null,
      voiceFillStatus: !!dialog?.querySelector('[role="status"][aria-label="Voice form fill"]'),
      submissionStatus: !!dialog?.querySelector('[role="status"][aria-label="Dispatch voice submission"]'),
      withoutWorkflowSelected: [...(dialog?.querySelectorAll("select") ?? [])].some(select => select.value === "__none"),
      focused: document.hasFocus(),
    };
  }));
});

function observeDispatch(page: Page) {
  const posts: { intent: string; backlog: boolean; dependencies: unknown[] }[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/tasks")) posts.push(request.postDataJSON());
  });
  return posts;
}

async function openDispatch(page: Page, utterance: () => Promise<void>) {
  // The banner can render while the opening snapshot is still pending. An edit made
  // then is folded into that snapshot instead of sending the separate edit POST.
  const opened = page.waitForResponse(response => {
    const request = response.request();
    if (request.method() !== "POST" || !response.url().endsWith("/api/voice/forms")) return false;
    const body: FormExchange = request.postDataJSON();
    return body.kind === "snapshot" && body.snapshot.formId === dispatchForm.id;
  });
  const [snapshot] = await Promise.all([opened, utterance()]);
  expect(snapshot.ok()).toBe(true);
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Voice fill active");
  return {
    dialog,
    task: dialog.getByPlaceholder("What should this agent do?"),
    submission: dialog.getByRole("status", { name: "Dispatch voice submission" }),
    stop: dialog.getByRole("button", { name: "Stop voice submission" }),
  };
}

async function finishWithoutWorkflow(page: Page, dialog: Locator, evidence?: Trail) {
  const workflow = dialog.locator("select").filter({ hasText: "finish without a Workflow" });
  evidence?.mark("workflow: reading selection");
  if (await workflow.inputValue() === "__none") {
    evidence?.mark("workflow: already without workflow; no edit expected");
    return;
  }
  const edited = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
    response.request().postDataJSON().kind === "edit");
  evidence?.mark("workflow: edit response waiter armed; selecting without workflow");
  await workflow.selectOption("__none");
  evidence?.mark("workflow: selection returned; awaiting edit response");
  // Begin the next capture after the daemon acknowledges the manual edit.
  const response = await edited;
  evidence?.mark(`workflow: edit response matched (${response.status()})`);
  expect(response.ok()).toBe(true);
}

async function speak(listener: Awaited<ReturnType<typeof activityListener>>, text: string) {
  await listener.nextCapture();
  await listener.final(text);
}

function acknowledgedTask(page: Page, intent: string) {
  return page.waitForResponse(response => {
    if (!response.url().endsWith("/api/voice/forms")) return false;
    const body = response.request().postDataJSON();
    return body.kind === "snapshot" && body.snapshot.fields.some((field: { id: string; value: unknown }) =>
      field.id === "intent" && field.value === intent);
  });
}

async function nextCheck(listener: Awaited<ReturnType<typeof activityListener>>) {
  let seen: VoiceFormCheck | undefined;
  await expect.poll(async () => {
    seen = await listener.check();
    return seen?.id;
  }).toBeDefined();
  return seen!;
}

test("the preview discloses provider use and the stoppable countdown", async ({ dashboard: page, daemon }) => {
  await page.goto(daemon.baseURL + "/#/settings/feature-flags");
  await page.getByRole("textbox", { name: "Filter feature flags" }).fill("Voice form fill");
  await expect(page.getByRole("button", { name: "Voice form fill: on" })).toBeVisible();
  await expect(page.getByText(/model providers can receive.+selected model and effort.+two-second countdown you can stop/)).toBeVisible();
});

test("standalone send it dispatches immediately and stores exactly one task", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const intent = "Fix the login timeout";
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture " + intent));
    await expect(task).toHaveValue(intent);
    await finishWithoutWorkflow(page, dialog);
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    const accepted = page.waitForResponse(response =>
      response.url().endsWith("/api/tasks") && response.request().method() === "POST");

    await sayAccepted(daemon, "send it");
    const response = await accepted;
    expect(response.ok()).toBe(true);
    expect(response.request().headers()[VOICE_FORM_CLAIM_HEADER]).toBeTruthy();
    const created = await response.json();
    await expect(dialog).toBeHidden();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ intent, backlog: false, dependencies: [] });
    const stored = await page.request.get(daemon.baseURL + "/api/tasks");
    expect(stored.ok()).toBe(true);
    expect(await stored.json()).toMatchObject([{ id: created.id, intent }]);
    expect(formTurns(daemon)).toHaveLength(1);
  } finally { listener.stop(); }
});

test("a standalone command uses the latest manual correction and explicitly files backlog once", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix login"));
    await expect(task).toHaveValue("Fix login");
    await task.fill("Fix login and cover expired links");
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
    await sayAccepted(daemon, "Add to backlog.");
    await expect(dialog).toBeHidden();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ intent: "Fix login and cover expired links", backlog: true });
    expect(formTurns(daemon)).toHaveLength(1);
  } finally { listener.stop(); }
});

test("the native task route refuses a schedule claim with only the header changed to backlog", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const prerequisite = await page.request.post(daemon.baseURL + "/api/tasks", {
      data: { repoRoot: daemon.repo, title: "Prepare login fixtures", intent: "Prepare login fixtures", kind: "ship",
        backlog: true, enabled: false, workflowId: null },
    });
    expect(prerequisite.ok()).toBe(true);
    const prerequisiteId = (await prerequisite.json()).id;
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Check login"));
    await expect(task).toHaveValue("Check login");
    await finishWithoutWorkflow(page, dialog);
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    await dialog.getByRole("button", { name: /Backlog details/ }).click();
    await dialog.getByRole("combobox", { name: "Add dependency" }).selectOption({ label: "Prepare login fixtures (ship)" });
    await expect(dialog.getByRole("button", { name: "Schedule after dependencies" })).toBeEnabled();

    const claim = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "claim");
    await page.route("**/api/tasks", async route => {
      const request = route.request();
      if (request.method() !== "POST") return route.continue();
      expect(request.postDataJSON()).toMatchObject({
        backlog: true, workflowId: null, dependencies: [{ type: "task", taskId: prerequisiteId }],
      });
      const headers = await request.allHeaders();
      expect(headers[VOICE_FORM_CLAIM_HEADER]).toBeTruthy();
      expect(headers[VOICE_FORM_OPERATION_HEADER]).toBe("schedule");
      // Keep the exact claimed body so only the native operation check can reject it.
      return route.continue({ headers: { ...headers, [VOICE_FORM_OPERATION_HEADER]: "backlog" } });
    });
    const refused = page.waitForResponse(response =>
      response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await sayAccepted(daemon, "send it");

    expect(await (await claim).json()).toBe(true);
    const response = await refused;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ error: "Voice submission is no longer pending. Review your draft and send again." });
    await expect(dialog.getByText(/Voice submission is no longer pending/)).toBeVisible();
    await expect(task).toBeEditable();
    await expect(task).toHaveValue("Check login");
    const stored = await page.request.get(daemon.baseURL + "/api/tasks");
    expect(stored.ok()).toBe(true);
    const tasks: { id: string }[] = await stored.json();
    expect(tasks.map(row => row.id)).toEqual([prerequisiteId]);
  } finally { listener.stop(); }
});

for (const [testName, header, value] of [
  ["the native task route refuses a valid voice claim from an agent caller", "x-mission-operation-actor", "agent"],
  ["the native task route refuses a valid operator voice claim with a text/plain content type", "content-type", "text/plain"],
] as const) {
  test(testName, async ({ dashboard: page, daemon }) => {
    const ready = offered(page);
    const listener = await beListener(daemon);
    try {
      await ready;
      const intent = "Check login permissions";
      const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture " + intent));
      await expect(task).toHaveValue(intent);
      await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
      const claim = page.waitForResponse(response =>
        response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "claim");
      await page.route("**/api/tasks", async route => {
        const request = route.request();
        if (request.method() !== "POST") return route.continue();
        const headers = await request.allHeaders();
        expect(headers[VOICE_FORM_CLAIM_HEADER]).toBeTruthy();
        expect(request.postDataJSON()).toMatchObject({ intent, backlog: true });
        return route.continue({ headers: { ...headers, [header]: value } });
      });
      const refused = page.waitForResponse(response =>
        response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      await sayAccepted(daemon, "Add to backlog");

      expect(await (await claim).json()).toBe(true);
      const response = await refused;
      expect(response.status()).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden", confirmedRefusal: true });
      await expect(task).toBeEditable();
      await expect(task).toHaveValue(intent);
      const stored = await page.request.get(daemon.baseURL + "/api/tasks");
      expect(stored.ok()).toBe(true);
      expect(await stored.json()).toEqual([]);
    } finally { listener.stop(); }
  });
}

test("the native task route rejects a changed Task under the authorized operation", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix login"));
    await expect(task).toHaveValue("Fix login");
    const claim = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
      response.request().postDataJSON().kind === "claim");
    await page.route("**/api/tasks", route => {
      const request = route.request();
      if (request.method() !== "POST") return route.continue();
      const body = request.postDataJSON();
      expect(body).toMatchObject({ intent: "Fix login", backlog: true });
      expect(request.headers()[VOICE_FORM_OPERATION_HEADER]).toBe("backlog");
      return route.continue({ postData: { ...body, intent: "Different valid task" } });
    }, { times: 1 });
    const refused = page.waitForResponse(response =>
      response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await sayAccepted(daemon, "Add to backlog");
    expect(await (await claim).json()).toBe(true);
    const response = await refused;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ confirmedRefusal: true });
    await expect(task).toHaveValue("Fix login");
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
    const stored = await page.request.get(daemon.baseURL + "/api/tasks");
    expect(stored.ok()).toBe(true);
    expect(await stored.json()).toEqual([]);
  } finally { listener.stop(); }
});

test("a queued send drains the last phrase and uses Schedule after dependencies", async ({ dashboard: page, daemon }) => {
  const title = "Prepare login fixtures";
  const prerequisite = await page.request.post(daemon.baseURL + "/api/tasks", {
    data: { repoRoot: daemon.repo, title, intent: title, kind: "ship", backlog: true, enabled: false, workflowId: null },
  });
  expect(prerequisite.ok()).toBe(true);
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, submission } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch"));
    await dialog.getByRole("button", { name: /Backlog details/ }).click();
    await dialog.getByRole("combobox", { name: "Add dependency" }).selectOption({ label: title + " (ship)" });
    await expect(dialog.getByRole("button", { name: "Schedule after dependencies" })).toBeDisabled();
    await sayAccepted(daemon, "submission fixture Cover the slow login path");
    await expect.poll(() => formTurns(daemon).length).toBe(1);
    await sayAccepted(daemon, "submit");
    await expect(submission).toHaveText("Waiting for the last phrase before Schedule after dependencies.");
    expect(posts).toHaveLength(0);
    releaseTurn(daemon);
    await expect(dialog).toBeHidden();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ intent: "Cover the slow login path", backlog: true });
    expect(posts[0].dependencies).toHaveLength(1);
    expect(formTurns(daemon)).toHaveLength(1);
  } finally { listener.stop(); }
});

test("a correction restarts the countdown and a fresh deadline permits exactly one dispatch", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  await speak(listener, "submission fixture Fix login and send it");
  await expect(task).toHaveValue("Fix login");
  await expect(submission).toContainText("Dispatch now in");
  const first = await nextCheck(listener);
  const corrected = "Fix login and cover expired links";
  await speak(listener, "submission fixture " + corrected);
  await expect(task).toHaveValue(corrected);
  await expect(submission).toHaveText("Dispatch now in 2 seconds.");
  const second = await nextCheck(listener);
  expect(second.id).not.toBe(first.id);
  expect(second.deadlineUs).toBeGreaterThan(first.deadlineUs);
  await expect(stop).toBeVisible();
  await expect(submission).toBeInViewport();
  expect(posts).toHaveLength(0);
  const accepted = page.waitForResponse(response =>
    response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  expect(await listener.acknowledge(first)).toBe(false);
  expect(await listener.acknowledge(second)).toBe(true);
  const response = await accepted;
  expect(response.ok()).toBe(true);
  const created = await response.json();
  await expect(dialog).toBeHidden();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ intent: corrected, backlog: false });

  const stored = await page.request.get(daemon.baseURL + "/api/tasks");
  expect(stored.ok()).toBe(true);
  const tasks = await stored.json();
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ id: created.id, intent: corrected });

  if (process.env.MC_E2E_EVIDENCE) {
    const sessions = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row");
    await expect(sessions).toHaveCount(1);
    await expect(sessions).toHaveClass(/tone-idle/);
    await sessions.click();
    const detail = page.locator(".console-detail");
    const openingTurn = detail.getByRole("article", { name: "you", exact: true }).locator(".turn-text");
    await expect(openingTurn).toHaveText(corrected);
    const goal = detail.locator(".goal");
    await expect(goal).toHaveText(corrected);
    await expect(goal).toBeInViewport();
    const tabs = await detail.getByRole("tab", { name: "Conversation", exact: true }).boundingBox();
    expect(tabs).not.toBeNull();
    await page.screenshot({
      path: join(artifactsDir("voice-form-submit-repair-round15"), "corrected-task-in-fleet.png"),
      clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: Math.ceil(tabs!.y + tabs!.height + 8) },
    });
  }
});

test("a countdown whose notice arrives too late leaves the draft open", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  const held = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  try {
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind !== "take") return route.continue();
      const response = await route.fetch();
      if ((await response.json()).status === "countdown") {
        held.resolve(route.request().postDataJSON().reference);
        await release.promise;
      }
      await route.fulfill({ response });
    });
    await speak(listener, "submission fixture Fix login and send it");
    const reference = await held.promise;
    expect(await listener.check()).toBeUndefined();
    await expect(submission).toContainText("Dispatch could not show the countdown in time");
    const delayed = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
      response.request().postDataJSON().reference === reference);
    release.resolve();
    expect(await (await delayed).finished()).toBeNull();
    await expect(submission).toContainText("Dispatch could not show the countdown in time");
    await expect(stop).toBeHidden();
    await expect(task).toHaveValue("Fix login");
    await expect(task).toBeEditable();
    const stored = await page.request.get(daemon.baseURL + "/api/tasks");
    expect(stored.ok()).toBe(true);
    expect(await stored.json()).toEqual([]);
    expect(posts).toHaveLength(0);
    if (process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round8"), "late-countdown.png") });
    }
  } finally { release.resolve(); }
});

for (const losesStop of [undefined, "before the countdown acknowledgment", "during the acknowledged countdown", "after a forward clock change"]) {
  test(losesStop ? `losing Stop ${losesStop} revokes the inferred send` :
    "the numeric countdown waits for the daemon acknowledgment while Stop is visible", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const ready = offered(page);
    const listener = await activityListener(daemon);
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
    // The historical timeout was in the edit waiter, before the Stop scenario began.
    const evidence = losesStop === "before the countdown acknowledgment" ? trail : undefined;
    await finishWithoutWorkflow(page, dialog, evidence);
    evidence?.mark("countdown: workflow precondition complete");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    const tookExecute = Promise.withResolvers<void>();
    try {
      await page.route("**/api/voice/forms", async route => {
        const { kind } = route.request().postDataJSON();
        if (losesStop && kind === "stop") {
          // Let the listener report positive coverage while the dashboard's Stop is in flight.
          await releaseStop.promise;
          return route.continue();
        }
        if (losesStop && kind === "take") {
          const response = await route.fetch();
          if ((await response.json()).kind === "execute") tookExecute.resolve();
          return route.fulfill({ response });
        }
        if (kind !== "countdown-presented") return route.continue();
        const response = await route.fetch();
        expect(await response.json()).toMatchObject({ kind: "countdown-started", endsAt: expect.any(Number) });
        started.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      await speak(listener, "submission fixture Fix login and send it");
      await started.promise;
      const check = await nextCheck(listener);
      await expect(submission).toHaveText("Starting the countdown for Dispatch now.");
      await expect(stop).toBeInViewport();
      expect(posts).toHaveLength(0);
      if (process.env.MC_E2E_EVIDENCE && !losesStop) {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round9"), "waiting-for-countdown.png") });
      }
      if (losesStop) {
        const clockChanged = losesStop === "after a forward clock change";
        const acknowledged = losesStop !== "before the countdown acknowledgment";
        if (acknowledged) {
          if (clockChanged) await page.clock.setSystemTime(new Date(Date.now() + 3_600_000));
          release.resolve();
          await expect(submission).toContainText(clockChanged ? "Checking speech before Dispatch now." : "Dispatch now in");
          // Let the watcher process the acknowledged timestamp while the button is still visible.
          if (clockChanged) await page.evaluate(() => new Promise<void>(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        }
        evidence?.mark("stop: moving button out of viewport");
        await page.setViewportSize({ width: 1280, height: 88 });
        await expect(stop).not.toBeInViewport();
        expect(await page.evaluate(() => document.hasFocus())).toBe(true);
        if (acknowledged) {
          // Restore the viewport before the original deadline, then confirm listener coverage.
          await page.setViewportSize({ width: 1280, height: 960 });
          expect(voiceHostTimeUs()).toBeLessThan(check.deadlineUs);
        }
        const outcome = page.waitForResponse(response => response.request().method() === "POST" &&
          (response.url().endsWith("/api/tasks") || (response.url().endsWith("/api/voice/forms") &&
            response.request().postDataJSON().kind === "stop")));
        release.resolve();
        expect(await listener.acknowledge(check)).toBe(true);
        await tookExecute.promise;
        evidence?.mark("stop: releasing interception gate");
        releaseStop.resolve();
        const stopped = await outcome;
        expect(stopped.url()).toMatch(/\/api\/voice\/forms$/);
        expect(stopped.ok()).toBe(true);
        await page.setViewportSize({ width: 1280, height: 960 });
        await expect(submission).toContainText("Voice submission stopped");
        await expect(task).toHaveValue("Fix login");
        await expect(task).toBeEditable();
        expect(posts).toHaveLength(0);
        const stored = await page.request.get(daemon.baseURL + "/api/tasks");
        expect(stored.ok()).toBe(true);
        expect(await stored.json()).toEqual([]);
        if (process.env.MC_E2E_EVIDENCE && clockChanged) {
          await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round13"), "revoked-after-clock-change.png") });
        }
        return;
      }
      release.resolve();
      await expect(submission).toContainText("Dispatch now in");
      expect(await listener.acknowledge(check)).toBe(true);
      await expect(dialog).toBeHidden();
      expect(posts).toHaveLength(1);
    } finally {
      release.resolve();
      releaseStop.resolve();
    }
  });
}

test("a failed countdown acknowledgment clears Stop and leaves the draft editable", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  let check: VoiceFormCheck | undefined;
  await page.route("**/api/voice/forms", async route => {
    if (route.request().postDataJSON().kind !== "countdown-presented") return route.continue();
    const started = await route.fetch();
    expect(started.ok()).toBe(true);
    check = await nextCheck(listener);
    return route.fulfill({ status: 503, json: { error: "Fixture lost the countdown acknowledgment" } });
  });
  const closed = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
    response.request().postDataJSON().kind === "close");
  await speak(listener, "submission fixture Fix login and send it");
  expect((await closed).ok()).toBe(true);
  expect(check).toBeDefined();
  expect(await listener.acknowledge(check!)).toBe(false);
  await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Finish manually");
  await expect(submission).toBeHidden();
  await expect(stop).toBeHidden();
  await expect(task).toHaveValue("Fix login");
  await expect(task).toBeEditable();
  expect(posts).toHaveLength(0);
  const stored = await page.request.get(daemon.baseURL + "/api/tasks");
  expect(stored.ok()).toBe(true);
  expect(await stored.json()).toEqual([]);
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round13"), "countdown-manual-fallback.png") });
  }
});

test("a rejected countdown acknowledgment clears Stop after the daemon retires the form", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  const rejectedPresentation = Promise.withResolvers<void>();
  await page.route("**/api/voice/forms", async route => {
    const { kind, windowId, instance } = route.request().postDataJSON();
    if (kind !== "countdown-presented") return route.continue();
    await expect(submission).toContainText("Starting the countdown");
    await expect(stop).toBeInViewport();
    // Retire the server-side binding without sending a replacement submission notice to the dashboard.
    const retired = await page.request.post(daemon.baseURL + "/api/voice/forms", {
      data: { kind: "close", windowId, instance },
    });
    expect(retired.ok()).toBe(true);
    const rejected = await route.fetch();
    expect(rejected.status()).toBe(409);
    await route.fulfill({ response: rejected });
    rejectedPresentation.resolve();
  });
  await speak(listener, "submission fixture Fix login and send it");
  await rejectedPresentation.promise;
  await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Finish manually");
  await expect(submission).toBeHidden();
  await expect(stop).toBeHidden();
  await expect(task).toHaveValue("Fix login");
  await expect(task).toBeEditable();
  expect(await listener.check()).toBeUndefined();
  expect(posts).toHaveLength(0);
  const stored = await page.request.get(daemon.baseURL + "/api/tasks");
  expect(stored.ok()).toBe(true);
  expect(await stored.json()).toEqual([]);
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round14"), "presentation-rejected.png") });
  }
});

test("spoken stop and the keyboard stop control keep the draft, then idle cancel closes it", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 540, height: 900 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  await speak(listener, "submission fixture Fix login and send it");
  await expect(submission).toContainText("Dispatch now in");
  const first = await nextCheck(listener);
  await expect.poll(() => voiceHostTimeUs()).toBeGreaterThanOrEqual(first.deadlineUs);
  await listener.nextCapture(first.deadlineUs - 20_000);
  expect(await listener.acknowledge(first)).toBe(true);
  expect(posts).toHaveLength(0);
  await listener.final("Don't send.");
  await expect(submission).toContainText("Voice submission stopped");
  await expect(task).toHaveValue("Fix login");
  await speak(listener, "submission fixture Fix login and send it");
  await expect(submission).toHaveText("Dispatch now in 2 seconds.");
  await expect(stop).toBeInViewport();
  await expect(stop).toHaveAccessibleDescription("Stop this send and keep editing the draft");
  expect(await stop.evaluate(element => element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  await stop.focus();
  await expect(stop).toBeFocused();
  if (process.env.MC_E2E_EVIDENCE) await dialog.screenshot({ path: join(artifactsDir("voice-form-submit"), "countdown-narrow.png") });
  await listener.nextCapture();
  await page.keyboard.press("Enter");
  await expect(submission).toContainText("Voice submission stopped");
  await listener.final("cancel");
  await expect(dialog).toBeVisible();
  await expect(task).toBeEditable();
  await expect(task).toHaveValue("Fix login");
  expect(posts).toHaveLength(0);
  expect(formTurns(daemon)).toHaveLength(2);
  await speak(listener, "cancel");
  await expect(dialog).toBeHidden();
});

test("a manual button wins a delayed voice claim and there is one POST", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  const release = Promise.withResolvers<void>();
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix the login button"));
    await expect(task).toHaveValue("Fix the login button");
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind !== "claim") return route.continue();
      await release.promise;
      await route.continue();
    });
    const claiming = page.waitForRequest(request => request.url().endsWith("/api/voice/forms") && request.postDataJSON().kind === "claim");
    await sayAccepted(daemon, "Add to backlog");
    await claiming;
    const closed = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "close");
    await dialog.getByRole("button", { name: "Add to backlog" }).click();
    await expect(dialog).toBeHidden();
    await closed;
    const claimResponse = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "claim");
    const settled = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "settle");
    release.resolve();
    expect((await claimResponse).status()).toBe(409);
    expect((await settled).status()).toBe(409);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ intent: "Fix the login button", backlog: true });
  } finally {
    release.resolve();
    listener.stop();
  }
});

test("the visible Stop cancels a spoken send replacing a countdown", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission, stop } = await openDispatch(page, () => listener.final("Dispatch"));
  const edited = page.waitForResponse(response =>
    response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "edit");
  await finishWithoutWorkflow(page, dialog);
  expect((await edited).ok()).toBe(true);
  await speak(listener, "submission fixture Fix login and send it");
  await expect(submission).toContainText("Dispatch now in");

  const replacement = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  await page.route("**/api/voice/forms", async route => {
    if (held || route.request().postDataJSON().kind !== "take") return route.continue();
    const response = await route.fetch();
    if ((await response.json()).kind === "execute") {
      held = true;
      replacement.resolve();
      await release.promise;
    }
    await route.fulfill({ response });
  });
  try {
    await speak(listener, "send it");
    await replacement.promise;
    // The daemon has switched attempts, but the dashboard still shows
    // the countdown's Stop control while the execution response is held.
    await expect(stop).toBeVisible();
    const stopping = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "stop");
    await stop.click();
    expect((await stopping).ok()).toBe(true);
  } finally {
    release.resolve();
  }
  await expect(submission).toContainText("Voice submission stopped");
  await expect(task).toHaveValue("Fix login");
  expect(posts).toHaveLength(0);
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round1"), "stopped-replacement.png") });
  }

  await speak(listener, "Add to backlog");
  await expect(dialog).toBeHidden();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ intent: "Fix login", backlog: true });
});

test("an edit while an accepted voice claim response is held prevents the task POST", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  const release = Promise.withResolvers<void>();
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Update login"));
    await expect(task).toHaveValue("Update login");
    const accepted = Promise.withResolvers<boolean>();
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind !== "claim") return route.continue();
      const response = await route.fetch();
      accepted.resolve(response.ok() && await response.json() === true);
      await release.promise;
      await route.fulfill({ response });
    });
    await sayAccepted(daemon, "Add to backlog");
    expect(await accepted.promise).toBe(true);
    const edited = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "edit");
    await task.fill("Update login with expired-link handling");
    expect((await edited).ok()).toBe(true);
    const settled = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "settle");
    release.resolve();
    expect((await settled).status()).toBe(409);
    expect(posts).toHaveLength(0);
    await expect(dialog).toBeVisible();
    await expect(task).toBeEditable();
    await expect(task).toHaveValue("Update login with expired-link handling");
  } finally {
    release.resolve();
    listener.stop();
  }
});

test("a spoken stop while an accepted claim response is held prevents the task POST", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await beListener(daemon);
  const release = Promise.withResolvers<void>();
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task, submission } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Update login"));
    await expect(task).toHaveValue("Update login");
    const accepted = Promise.withResolvers<boolean>();
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind !== "claim") return route.continue();
      const response = await route.fetch();
      accepted.resolve(response.ok() && await response.json() === true);
      await release.promise;
      await route.fulfill({ response });
    });
    await sayAccepted(daemon, "Add to backlog");
    expect(await accepted.promise).toBe(true);
    await expect(submission).toContainText("Preparing Add to backlog");
    await sayAccepted(daemon, "cancel");
    await expect(submission).toContainText("Voice submission stopped");
    const settled = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "settle");
    release.resolve();
    expect((await settled).status()).toBe(409);
    expect(posts).toHaveLength(0);
    await expect(dialog).toBeVisible();
    await expect(task).toBeEditable();
    await expect(task).toHaveValue("Update login");
    if (process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round2"), "stop-during-claim.png") });
    }
  } finally {
    release.resolve();
    listener.stop();
  }
});

for (const stopWith of ["speech", "button"] as const) {
  test(`the native task route refuses a claimed send stopped by ${stopWith} before the write`, async ({ dashboard: page, daemon }) => {
    const ready = offered(page);
    const listener = await beListener(daemon);
    const release = Promise.withResolvers<void>();
    try {
      await ready;
      const { dialog, task, submission, stop } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Check login"));
      await expect(task).toHaveValue("Check login");
      const attempted = Promise.withResolvers<void>();
      await page.route("**/api/tasks", async route => {
        if (route.request().method() !== "POST") return route.continue();
        attempted.resolve();
        await release.promise;
        await route.continue();
      });
      await sayAccepted(daemon, "Add to backlog");
      await attempted.promise;
      if (stopWith === "speech") await sayAccepted(daemon, "stop");
      else await stop.click();
      await expect(submission).toContainText("Voice submission stopped");

      const refused = page.waitForResponse(response =>
        response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      release.resolve();
      expect((await refused).status()).toBe(409);
      await expect(task).toBeEditable();
      await expect(dialog.getByText(/Voice submission is no longer pending/)).toBeVisible();
      await expect(task).toHaveValue("Check login");
      const tasks: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
      expect(tasks.filter(row => row.intent === "Check login")).toEqual([]);
    } finally {
      release.resolve();
      listener.stop();
    }
  });
}

test("hold on and send it rewind their extending previews before acting", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task, submission } = await openDispatch(page, () => listener.final("Dispatch"));
  await finishWithoutWorkflow(page, dialog);
  await speak(listener, "submission fixture Fix login and send it");
  await expect(submission).toContainText("Dispatch now in");

  const holdPreview = acknowledgedTask(page, "hold");
  await listener.nextCapture();
  await listener.activity("words", "hold");
  await listener.activity("pause");
  expect((await holdPreview).ok()).toBe(true);
  await expect(task).toHaveValue("hold");
  await listener.final("hold on");
  await expect(task).toHaveValue("Fix login");
  await expect(submission).toContainText("Voice submission stopped");
  expect(posts).toHaveLength(0);

  const sendPreview = acknowledgedTask(page, "send");
  await listener.nextCapture();
  await listener.activity("words", "send");
  await listener.activity("pause");
  expect((await sendPreview).ok()).toBe(true);
  await expect(task).toHaveValue("send");
  expect(posts).toHaveLength(0);
  const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await listener.final("send it");
  expect((await write).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ intent: "Fix login", backlog: false });
});

test("idle Cancel restores the acknowledged preview before closing Dispatch", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const posts = observeDispatch(page);
  const { dialog, task } = await openDispatch(page, () => listener.final("Dispatch"));
  const filled = acknowledgedTask(page, "Fix login");
  await speak(listener, "submission fixture Fix login");
  expect((await filled).ok()).toBe(true);
  await expect(task).toHaveValue("Fix login");

  const preview = acknowledgedTask(page, "can");
  await listener.nextCapture();
  await listener.activity("words", "can");
  await listener.activity("pause");
  expect((await preview).ok()).toBe(true);
  await expect(task).toHaveValue("can");
  const rewind = acknowledgedTask(page, "Fix login");
  const rewindHeld = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind === "snapshot") {
        rewindHeld.resolve();
        await release.promise;
      }
      await route.continue();
    });
    await listener.final("cancel");
    await rewindHeld.promise;
    await expect(task).toHaveValue("Fix login");
    await expect(dialog).toBeVisible();
    release.resolve();
    expect((await rewind).ok()).toBe(true);
    await expect(dialog).toBeHidden();
  } finally { release.resolve(); }

  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  await expect(task).toHaveValue("Fix login");
  await expect(task).toBeEditable();
  expect(posts).toHaveLength(0);
});

for (const preceding of ["a correction preview", "a settled refused write"] as const) {
  test(`spoken Cancel keeps Dispatch open after ${preceding} blocks the send`, async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const ready = offered(page);
    const listener = await activityListener(daemon);
    const requestHeld = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await ready;
      const { dialog, task, submission } = await openDispatch(page, () => listener.final("Dispatch"));
      const filled = acknowledgedTask(page, "Fix login");
      await speak(listener, "submission fixture Fix login");
      expect((await filled).ok()).toBe(true);
      await expect(task).toHaveValue("Fix login");

      await page.route("**/api/tasks", async route => {
        requestHeld.resolve();
        await release.promise;
        await route.continue();
      }, { times: 1 });
      await speak(listener, "Add to backlog");
      await requestHeld.promise;
      await listener.nextCapture();
      if (preceding === "a correction preview") {
        const preview = acknowledgedTask(page, "can");
        await listener.activity("words", "can");
        await listener.activity("pause");
        expect((await preview).ok()).toBe(true);
        await expect(task).toHaveValue("can");
        await expect(submission).toContainText("Voice submission stopped");
      }

      const refused = page.waitForResponse(response =>
        response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      const settled = page.waitForResponse(response =>
        response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "settle");
      release.resolve();
      expect((await refused).status()).toBe(409);
      // The refusal has already retired the attempt before the browser settles it.
      expect((await settled).status()).toBe(409);

      await listener.final("cancel");
      await expect(task).toHaveValue("Fix login");
      await expect(submission).toContainText("Voice submission stopped");
      await expect(task).toBeEditable();
      const stored = await page.request.get(daemon.baseURL + "/api/tasks");
      expect(stored.ok()).toBe(true);
      expect(await stored.json()).toEqual([]);
      if (process.env.MC_E2E_EVIDENCE && preceding === "a correction preview") {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round10"), "cancel-retains-draft.png") });
      }

      await speak(listener, "cancel");
      await expect(dialog).toBeHidden();
    } finally { release.resolve(); }
  });
}

test("a spoken correction revokes the claimed draft and a fresh send uses the correction", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const ready = offered(page);
  const listener = await beListener(daemon);
  const release = Promise.withResolvers<void>();
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix login"));
    await expect(task).toHaveValue("Fix login");
    const pending = Promise.withResolvers<void>();
    let held = false;
    await page.route("**/api/tasks", async route => {
      if (held || route.request().method() !== "POST") return route.continue();
      held = true;
      pending.resolve();
      await release.promise;
      await route.continue();
    });
    await sayAccepted(daemon, "Add to backlog");
    await pending.promise;

    const correction = "Fix login and cover expired links";
    const applied = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
      response.request().postDataJSON().kind === "snapshot" &&
      response.request().postDataJSON().snapshot.fields.some((field: { id: string; value: unknown }) =>
        field.id === "intent" && field.value === correction));
    await sayAccepted(daemon, "submission fixture " + correction);
    await expect(task).toHaveValue(correction);
    expect((await applied).ok()).toBe(true);

    const refused = page.waitForResponse(response =>
      response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    release.resolve();
    expect((await refused).status()).toBe(409);
    await expect(dialog.getByText(/Voice submission is no longer pending/)).toBeVisible();
    await expect(task).toBeEditable();
    await expect(task).toHaveValue(correction);
    const tasks: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
    expect(tasks).toHaveLength(0);
    if (process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round3"), "corrected-draft.png") });
    }

    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
    await sayAccepted(daemon, "Add to backlog");
    await expect(dialog).toBeHidden();
    expect(posts.map(post => post.intent)).toEqual(["Fix login", correction]);
    const saved: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
    expect(saved.map(row => row.intent)).toEqual([correction]);
  } finally {
    release.resolve();
    listener.stop();
  }
});

test.describe("native dispatch preparation", () => {
  // The Playwright worker can run more than one of these tests. Its temp root owns the Git shim.
  const binDir = tempDir("mc-e2e-dispatch-check-");
  const git = join(binDir, "git");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(git, [
    "#!/bin/sh",
    'if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "--show-toplevel" ] && [ -e "$2/.git/hold-dispatch-check" ]; then',
    // A background repository probe can race the task route. Hold all matching probes until release.
    '  : > "$2/.git/dispatch-check-entered"',
    '  while [ ! -e "$2/.git/release-dispatch-check" ]; do sleep 0.025; done',
    "fi",
    'if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "--show-toplevel" ] && [ -e "$2/.git/refuse-dispatch-check" ]; then',
    '  exit 128',
    "fi",
    `exec '${realGit.replaceAll("'", "'\\''")}' "$@"`,
    "",
  ].join("\n"), { mode: 0o755 });
  test.use({ daemonEnv: { MISSION_GIT_BIN: git } });

  for (const status of [503, 409]) {
    test(`a Stop response of ${status} leaves native preparation visible until the task outcome`, async ({ dashboard: page, daemon }) => {
      await page.setViewportSize({ width: 1280, height: 960 });
      const hold = join(daemon.repo, ".git", "hold-dispatch-check");
      const entered = join(daemon.repo, ".git", "dispatch-check-entered");
      const release = join(daemon.repo, ".git", "release-dispatch-check");
      const ready = offered(page);
      const listener = await beListener(daemon);
      try {
        await ready;
        const posts = observeDispatch(page);
        const { dialog, task, submission, stop } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Check login"));
        await page.route("**/api/voice/forms", route => route.request().postDataJSON().kind === "stop"
          ? route.fulfill({ status, json: { error: "Fixture did not confirm Stop" } })
          : route.continue());
        await page.route("**/api/tasks", route => {
          if (route.request().method() === "POST") writeFileSync(hold, "");
          return route.continue();
        });
        const outcome = page.waitForResponse(response =>
          response.url().endsWith("/api/tasks") && response.request().method() === "POST");
        await sayAccepted(daemon, "Add to backlog");
        await withState(() => expect.poll(() => existsSync(entered)).toBe(true), () => ({
          taskPosts: posts.length, held: existsSync(hold), status,
        }));
        await expect(submission).toContainText("Preparing Add to backlog");

        await stop.click();
        await expect(submission).toContainText("Stop could not be confirmed. This submission may still go through.");
        await expect(submission).toContainText("Preparing Add to backlog");
        await expect(stop).toBeEnabled();
        await expect(task).toHaveValue("Check login");
        expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);
        if (process.env.MC_E2E_EVIDENCE && status === 503) {
          await page.mouse.move(0, 0);
          await dialog.screenshot({ path: join(artifactsDir("voice-form-stop-failure"), "stop-unconfirmed.png") });
        }

        writeFileSync(release, "");
        expect((await outcome).ok()).toBe(true);
        await expect(dialog).toBeHidden();
        expect(posts).toHaveLength(1);
        const stored: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
        expect(stored.map(row => row.intent)).toEqual(["Check login"]);
      } finally {
        writeFileSync(release, "");
        listener.stop();
      }
    });
  }

  test("an unresolved Stop during inferred native preparation prevents the task write", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const ready = offered(page);
    const listener = await activityListener(daemon);
    const hold = join(daemon.repo, ".git", "hold-dispatch-check");
    const entered = join(daemon.repo, ".git", "dispatch-check-entered");
    const release = join(daemon.repo, ".git", "release-dispatch-check");
    try {
      await ready;
      const posts = observeDispatch(page);
      const { dialog, task, submission } = await openDispatch(page, () => listener.final("Dispatch"));
      await finishWithoutWorkflow(page, dialog);
      await page.route("**/api/tasks", route => {
        if (route.request().method() === "POST") writeFileSync(hold, "");
        return route.continue();
      });
      const outcome = page.waitForResponse(response =>
        response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      await speak(listener, "submission fixture Fix login and send it");
      const check = await nextCheck(listener);
      await expect(submission).toContainText("Dispatch now in");
      expect(await listener.acknowledge(check)).toBe(true);
      await expect.poll(() => existsSync(entered)).toBe(true);
      await expect(submission).toContainText("Preparing Dispatch now");
      const onsetUs = voiceHostTimeUs();
      expect(onsetUs).toBeGreaterThan(check.deadlineUs);
      await listener.nextCapture(onsetUs);

      writeFileSync(release, "");
      const refused = await outcome;
      expect(refused.status()).toBe(409);
      expect(await refused.json()).toMatchObject({ confirmedRefusal: true, error: expect.stringContaining("no longer pending") });
      await listener.final("stop");
      await expect(submission).toContainText("Voice submission stopped");
      await expect(task).toBeEditable();
      await expect(task).toHaveValue("Fix login");
      expect(posts).toHaveLength(1);
      const stored = await page.request.get(daemon.baseURL + "/api/tasks");
      expect(stored.ok()).toBe(true);
      expect(await stored.json()).toEqual([]);
    } finally {
      writeFileSync(release, "");
    }
  });

  test("a native preparation refusal allows an immediate spoken retry without settlement or edits", async ({ dashboard: page, daemon }) => {
    const ready = offered(page);
    const listener = await beListener(daemon);
    const refusalMarker = join(daemon.repo, ".git", "refuse-dispatch-check");
    try {
      await ready;
      const posts = observeDispatch(page);
      const { dialog, task, submission } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix login"));
      await expect(task).toHaveValue("Fix login");
      await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();

      let edits = 0;
      const dropped = Promise.withResolvers<void>();
      await page.route("**/api/voice/forms", async route => {
        const { kind } = route.request().postDataJSON();
        if (kind === "edit") edits++;
        if (kind !== "settle") return route.continue();
        await route.abort();
        dropped.resolve();
      });
      let failPreparation = true;
      await page.route("**/api/tasks", async route => {
        if (failPreparation && route.request().method() === "POST") {
          failPreparation = false;
          // Fail the native repository check after the browser has acquired its claim.
          writeFileSync(refusalMarker, "");
        }
        return route.continue();
      });
      const claimed = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
        response.request().postDataJSON().kind === "claim");
      const refused = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      await sayAccepted(daemon, "Add to backlog");
      expect((await claimed).ok()).toBe(true);
      const refusal = await refused;
      expect(refusal.status()).toBe(400);
      expect(await refusal.json()).toEqual({ error: `not a git repository: ${daemon.repo}`, confirmedRefusal: true });
      rmSync(refusalMarker);
      await dropped.promise;
      await expect(submission).toBeHidden();
      await expect(task).toBeEditable();
      expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);

      await sayAccepted(daemon, "Add to backlog");
      await expect(dialog).toBeHidden();
      expect(edits).toBe(0);
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual(posts[0]);
      const stored: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
      expect(stored.map(row => row.intent)).toEqual(["Fix login"]);
    } finally {
      rmSync(refusalMarker, { force: true });
      listener.stop();
    }
  });

  for (const input of ["Stop", "An autopilot setting edit"] as const) {
    test(`${input} revokes the claim during the daemon's asynchronous repository check`, async ({ dashboard: page, daemon }) => {
      const hold = join(daemon.repo, ".git", "hold-dispatch-check");
      const entered = join(daemon.repo, ".git", "dispatch-check-entered");
      const release = join(daemon.repo, ".git", "release-dispatch-check");
      const ready = offered(page);
      const listener = await beListener(daemon);
      try {
        await ready;
        const { dialog, task, submission, stop } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Check login"));
        await expect(task).toHaveValue("Check login");
        await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
        const autopilot = dialog.getByRole("switch", { name: "Allow backlog autopilot to schedule this task" });
        if (input !== "Stop") {
          await dialog.getByRole("button", { name: /Backlog details/ }).click();
          await expect(autopilot).toBeChecked();
        }

        await page.route("**/api/tasks", route => {
          if (route.request().method() === "POST") {
            expect(route.request().postDataJSON().repoRoot).toBe(daemon.repo);
            // Forward immediately. Only the Git subprocess in the daemon waits.
            writeFileSync(hold, "");
          }
          return route.continue();
        });
        const refused = page.waitForResponse(response =>
          response.url().endsWith("/api/tasks") && response.request().method() === "POST");
        await sayAccepted(daemon, "Add to backlog");
        await expect.poll(() => existsSync(entered)).toBe(true);
        await expect(submission).toContainText("Preparing Add to backlog");
        if (input === "Stop") await stop.click();
        else {
          const edit = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
            response.request().postDataJSON().kind === "edit");
          await autopilot.click();
          await expect(autopilot).not.toBeChecked();
          expect((await edit).ok()).toBe(true);
        }
        await expect(submission).toContainText("Voice submission stopped", { timeout: 5_000 });

        writeFileSync(release, "");
        expect((await refused).status()).toBe(409);
        await expect(dialog.getByText(/Voice submission is no longer pending/)).toBeVisible();
        await expect(task).toBeEditable();
        await expect(task).toHaveValue("Check login");
        if (input !== "Stop") {
          await expect(autopilot).not.toBeChecked();
          if (process.env.MC_E2E_EVIDENCE) {
            await page.setViewportSize({ width: 1280, height: 960 });
            await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round9"), "retained-autopilot-edit.png") });
          }
        }
        const stored = await page.request.get(daemon.baseURL + "/api/tasks");
        expect(stored.ok()).toBe(true);
        expect(await stored.json()).toEqual([]);
      } finally {
        writeFileSync(release, "");
        listener.stop();
      }
    });
  }
});

test("failed workflow preparation prevents the task write and a fresh voice command can retry", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  let workflowUnavailable = true;
  await page.route("**/api/workflows/config", route => workflowUnavailable
    ? route.fulfill({ status: 503, json: { error: "Fixture workflow config unavailable" } })
    : route.continue());
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    let claims = 0;
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/voice/forms") &&
          request.postDataJSON().kind === "claim") claims++;
    });
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Check login options"));
    await expect(task).toHaveValue("Check login options");
    const edited = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "edit");
    await dialog.getByLabel("Kind").selectOption("scout");
    expect((await edited).ok()).toBe(true);
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
    const failedRead = page.waitForResponse(response => response.url().endsWith("/api/workflows/config") && response.status() === 503);
    const settled = page.waitForResponse(response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "settle");
    await sayAccepted(daemon, "Add to backlog");
    await failedRead;
    const workflowError = dialog.getByText(/this kind's After work default is unknown/);
    await expect(workflowError).toBeVisible();
    expect((await settled).ok()).toBe(true);
    expect(claims).toBe(0);
    expect(posts).toHaveLength(0);
    await expect(task).toBeEditable();
    await expect(task).toHaveValue("Check login options");
    if (process.env.MC_E2E_EVIDENCE) {
      await workflowError.scrollIntoViewIfNeeded();
      await dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round1"), "workflow-preparation-error.png") });
    }

    workflowUnavailable = false;
    const recovered = page.waitForResponse(response => response.url().endsWith("/api/workflows/config") && response.ok());
    await sayAccepted(daemon, "Add to backlog");
    await recovered;
    await expect(dialog).toBeHidden();
    expect(claims).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ intent: "Check login options", backlog: true });
  } finally { listener.stop(); }
});

test("a disabled backlog label and a failed POST leave the draft available for a new attempt", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task, submission } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch"));
    await sayAccepted(daemon, "Add to backlog");
    await expect(submission).toContainText("could not be verified");
    expect(posts).toHaveLength(0);
    expect(formTurns(daemon)).toHaveLength(0);
    await sayAccepted(daemon, "submission fixture Update login");
    await expect(task).toHaveValue("Update login");
    await page.route("**/api/tasks", route => route.fulfill({ status: 500,
      json: { error: "Fixture dispatch refused", confirmedRefusal: true } }), { times: 1 });
    await sayAccepted(daemon, "Add to backlog");
    await expect(dialog.getByText("Fixture dispatch refused")).toBeVisible();
    await expect(task).toHaveValue("Update login");
    expect(posts).toHaveLength(1);
    await sayAccepted(daemon, "Add to backlog");
    await expect(dialog).toBeHidden();
    expect(posts).toHaveLength(2);
    await openDispatch(page, () => sayAccepted(daemon, "Dispatch"));
    await expect(task).toHaveValue("");
    await expect(submission).toBeHidden();
  } finally { listener.stop(); }
});

test("a native confirmed refusal allows a fresh spoken send when settlement is lost", async ({ dashboard: page, daemon }) => {
  const title = "Prepare a dependency";
  const prerequisite = await page.request.post(daemon.baseURL + "/api/tasks", {
    data: { repoRoot: daemon.repo, title, intent: title, kind: "ship", backlog: true, enabled: false, workflowId: null },
  });
  expect(prerequisite.ok()).toBe(true);
  const { id } = await prerequisite.json();
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fix login"));
    await expect(task).toHaveValue("Fix login");
    await dialog.getByRole("button", { name: /Backlog details/ }).click();
    await dialog.getByRole("combobox", { name: "Add dependency" }).selectOption({ label: title + " (ship)" });
    await expect(dialog.getByRole("button", { name: "Schedule after dependencies" })).toBeEnabled();

    const dropped = Promise.withResolvers<void>();
    await page.route("**/api/voice/forms", async route => {
      if (route.request().postDataJSON().kind !== "settle") return route.continue();
      await route.abort();
      dropped.resolve();
    });
    let deletePrerequisite = true;
    await page.route("**/api/tasks", async route => {
      if (deletePrerequisite && route.request().method() === "POST") {
        deletePrerequisite = false;
        // The draft has been claimed. Remove the dependency before the native route consumes the claim.
        expect((await page.request.delete(daemon.baseURL + "/api/tasks/" + id)).ok()).toBe(true);
      }
      return route.continue();
    });
    const refused = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await sayAccepted(daemon, "Add to backlog");
    const refusal = await refused;
    expect(refusal.status()).toBe(409);
    expect(await refusal.json()).toEqual({ error: "dependency task is no longer available", confirmedRefusal: true });
    await dropped.promise;
    await expect(dialog.getByText("dependency task is no longer available", { exact: true })).toBeVisible();
    await expect(task).toHaveValue("Fix login");
    await expect(task).toBeEditable();
    expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);
    const edited = page.waitForResponse(response => response.url().endsWith("/api/voice/forms") &&
      response.request().postDataJSON().kind === "edit");
    await dialog.getByRole("button", { name: "Remove dependency: unavailable" }).click();
    expect((await edited).ok()).toBe(true);
    await sayAccepted(daemon, "Add to backlog");
    await expect(dialog).toBeHidden();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ intent: "Fix login", backlog: true, dependencies: [] });
    const stored: { intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
    expect(stored.map(row => row.intent)).toEqual(["Fix login"]);
  } finally { listener.stop(); }
});

for (const responseFailure of ["lost response", "ambiguous 503"] as const) {
  test(`a successful POST followed by ${responseFailure} keeps the draft without retrying the task`, async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const ready = offered(page);
    const listener = await beListener(daemon);
    try {
      await ready;
      const posts = observeDispatch(page);
      const { dialog, task } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture File the login task"));
      await expect(task).toHaveValue("File the login task");
      const saved = Promise.withResolvers<string>();
      await page.route("**/api/tasks", async route => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        saved.resolve((await response.json()).id);
        if (responseFailure === "lost response") await route.abort("failed");
        else await route.fulfill({ status: 503, json: { error: "Dispatch result unavailable" } });
      }, { times: 1 });
      await sayAccepted(daemon, "Add to backlog");
      await expect(dialog.getByText(/Dispatch could not be confirmed/)).toBeVisible();
      await expect(task).toHaveValue("File the login task");
      await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeDisabled();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      const reopened = await openDispatch(page, () => sayAccepted(daemon, "Dispatch"));
      await expect(reopened.task).toHaveValue("File the login task");
      await expect(reopened.dialog.getByText(/Dispatch could not be confirmed/)).toBeVisible();
      await sayAccepted(daemon, "Add to backlog");
      await expect(reopened.submission).toContainText("Voice submission could not be verified");
      if (process.env.MC_E2E_EVIDENCE && responseFailure === "ambiguous 503") {
        await page.mouse.move(10, 10);
        await reopened.dialog.screenshot({ path: join(artifactsDir("voice-form-submit-repair-round9"), "unknown-outcome.png") });
      }
      const tasks: { id: string; intent: string }[] = await (await page.request.get(daemon.baseURL + "/api/tasks")).json();
      expect(tasks.filter(row => row.intent === "File the login task")).toEqual([
        expect.objectContaining({ id: await saved.promise, intent: "File the login task" }),
      ]);
      expect(posts).toHaveLength(1);
    } finally { listener.stop(); }
  });
}

test("disconnect retires a queued send before its late provider reply", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const posts = observeDispatch(page);
    const initial = acknowledgedTask(page, "Fill a draft");
    const { dialog, submission } = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture Fill a draft"));
    expect((await initial).ok()).toBe(true);
    await sayAccepted(daemon, "submission fixture slow login replacement");
    await expect.poll(() => formTurns(daemon).length).toBe(2);
    await sayAccepted(daemon, "Add to backlog");
    await expect(submission).toContainText("Waiting for the last phrase");
    const reconnected = offered(page);
    await page.reload();
    await reconnected;
    releaseTurn(daemon);
    await expect(dialog).toBeHidden();
    const fresh = await openDispatch(page, () => sayAccepted(daemon, "Dispatch submission fixture New draft"));
    await expect(fresh.task).toHaveValue("New draft");
    await expect(fresh.submission).toBeHidden();
    expect(posts).toHaveLength(0);
  } finally { listener.stop(); }
});
