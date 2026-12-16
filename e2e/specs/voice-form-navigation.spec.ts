import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { api } from "../fixtures/final-bundle.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { openFeatureFlagsAdvanced } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { postCachePlan, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { activityListener, formTurns, releaseTurn } from "../fixtures/voice-form.ts";
import { voiceToken } from "../fixtures/voice.ts";

const flag = (daemon: DaemonHandle, id: string, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
const report = (page: Page, target: string, offered = true) => page.waitForResponse(r =>
  r.ok() && r.url().endsWith("/api/voice/open-cards") &&
  !!r.request().postDataJSON().formTargets?.includes(target) === offered);
const format = (page: Page) => page.getByRole("checkbox", { name: "Format messages" });
const flash = (page: Page, anchor: string) => page.locator(`[data-anchor="${anchor}"].settings-flash`);
const lookup = (page: Page) => page.getByRole("status", { name: "Voice settings lookup" });
const track = (page: Page) => page.getByRole("heading", { name: "Your track" });

async function capture(page: Page, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-form-navigation");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name + ".png") });
}

async function start(page: Page, daemon: DaemonHandle) {
  await flag(daemon, "achievements", true);
  await setupCards(page, daemon);
  const ready = report(page, "settings");
  await flag(daemon, "voice-form-fill", true);
  const listener = await activityListener(daemon);
  await ready;
  const writes: string[] = [];
  const submissions: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (["GET", "HEAD"].includes(request.method())) return;
    if (path === "/api/tasks" || path.endsWith("/resolve")) submissions.push(path);
    if (/^\/api\/(?:ui\/config|feature-flags|voice\/(?:config|confirmation)|sessions\/.*\/(?:message|send))$/.test(path)) writes.push(path);
  });
  let first = true;
  return { listener, writes, submissions, async say(text: string) {
    if (!first) await listener.nextCapture();
    first = false;
    await listener.final(text);
  } };
}

test("repeat jumps and Achievements taking over an active Settings lookup stay local and read-only", async ({ dashboard: page, daemon }) => {
  const { listener, writes, submissions, say } = await start(page, daemon);
  await listener.activity("words", "Settings");
  await expect(lookup(page)).toContainText("Say the name");
  const { config: beforeConfig } = await api<{ config: { richText: boolean } }>(daemon, "/api/ui/config");
  const before = beforeConfig.richText;
  await say("Settings");
  await say("Format messages");
  const highlighted = flash(page, "display/format-messages");
  await expect(highlighted).toBeInViewport();
  await capture(page, "jump");
  await expect(highlighted).toHaveCount(0);
  await say("Settings format messages");
  await expect(highlighted).toBeInViewport();
  expect(await format(page).isChecked()).toBe(before);
  await say("Achievements");
  await expect(track(page)).toBeVisible();

  await say("Settings");
  await expect(lookup(page)).toContainText("Say the name of a setting");
  await capture(page, "active-lookup");
  await say("Achievements");
  await expect(track(page)).toBeVisible();
  await expect(lookup(page)).toBeHidden();
  await capture(page, "achievements");
  await page.getByRole("button", { name: /^Settings\b/ }).click();
  await openDisplaySection(page, "Conversation");
  await expect(format(page)).toBeVisible();
  await expect(lookup(page)).toBeHidden();
  expect(await format(page).isChecked()).toBe(before);
  await capture(page, "settings-return");
  expect(formTurns(daemon)).toEqual([]);
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
  expect(await api(daemon, "/api/voice/heard")).toMatchObject({ entries: [] });
});

test("Dispatch takes over an active Settings lookup and leaves the spoken draft unsubmitted", async ({ dashboard: page, daemon }) => {
  const { say, writes, submissions } = await start(page, daemon);
  await say("Settings");
  await expect(lookup(page)).toContainText("Say the name of a setting");
  const settings = page.url();
  const draft = "fix the login timeout";
  await say("Dispatch " + draft);
  const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dispatch);
  await expect(dispatch.getByPlaceholder("What should this agent do?")).toHaveValue(draft);
  await expect(dispatch.getByRole("status", { name: "Dispatch voice submission" })).toBeHidden();
  expect(formTurns(daemon)).toMatchObject([{ form: { formId: "dispatch" }, speech: [{ text: draft }] }]);
  await capture(page, "dispatch-takeover");

  await dispatch.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dispatch).toBeHidden();
  await expect(page).toHaveURL(settings);
  await expect(page.getByRole("region", { name: "Display sections" })).toBeVisible();
  await expect(lookup(page)).toBeHidden();
  await capture(page, "dispatch-return");
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
  expect(await api(daemon, "/api/tasks")).toHaveLength(0);
});

test("a rejected Dispatch snapshot after Settings takeover returns the draft to manual editing", async ({ dashboard: page, daemon }) => {
  const { say, writes, submissions } = await start(page, daemon);
  await say("Settings");
  await expect(lookup(page)).toContainText("Say the name of a setting");
  await page.route("**/api/voice/forms", route => {
    const request = route.request().postDataJSON();
    if (request.kind === "snapshot" && request.snapshot.formId === "dispatch") {
      return route.fulfill({ status: 409, json: { error: "Snapshot expired" } });
    }
    return route.continue();
  });
  await say("Dispatch fix the login timeout");
  const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dispatch);
  await expect(dispatch.getByRole("status", { name: "Voice form fill" })).toContainText("Finish manually");
  await expect(dispatch.getByPlaceholder("What should this agent do?")).toBeEditable();
  await capture(page, "dispatch-manual");
  await dispatch.getByRole("button", { name: "Close", exact: true }).click();
  await expect(lookup(page)).toBeHidden();
  expect(formTurns(daemon)).toEqual([]);
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
});

test("ambiguous destinations wait for keyboard, speech or pointer selection and hidden controls are absent", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "task-shaping", false);
  const { say, writes, submissions } = await start(page, daemon);
  await say("Settings confirmation");
  const chooser = page.getByRole("region", { name: "Voice navigation" });
  const button = chooser.getByRole("button", { name: /Voice .*Confirmation card/ });
  await expect(button).toBeVisible();
  await button.focus();
  for (const width of [1280, 560]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(button).toBeFocused();
    await expect(button).toBeInViewport();
    expect(await chooser.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await capture(page, "choices-" + width);
  }
  await button.press("Enter");
  await expect(flash(page, "voice/confirmation")).toBeVisible();
  const placement = page.getByRole("group", { name: "Confirmation card" }).getByRole("radio", { name: /Corner toast/ });
  await expect(placement).toBeChecked();
  await say("Settings confirmation");
  const spoken = chooser.getByRole("button", { name: /Voice .*Say who you focused/ });
  await expect(spoken).toBeVisible();
  await say("Choose setting " + (await spoken.innerText()).split(".")[0]);
  await expect(flash(page, "voice/focus-spoken")).toBeInViewport();
  await expect(chooser).toBeHidden();
  await say("Settings confirmation");
  await expect(flash(page, "voice/confirmation")).toHaveCount(0);
  await button.click();
  await expect(chooser).toBeHidden();
  await expect(flash(page, "voice/confirmation")).toBeInViewport();
  await expect(placement).toBeChecked();
  await capture(page, "pointer");
  await say("Settings Shapers");
  await expect(lookup(page)).toContainText("No matching setting");
  await expect(page.getByRole("tab", { name: "Task shaping" })).toHaveCount(0);
  await say("cancel");
  await expect(page).toHaveURL(/#\/fleet/);
  expect(formTurns(daemon)).toEqual([]);
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
});

test("uncertainty waits, a provider match tags the jump and forged submit intent has no action", async ({ dashboard: page, daemon }) => {
  const { say, submissions, writes, listener } = await start(page, daemon);
  await say("Settings uncertain markdown please");
  await expect(lookup(page)).toContainText("Unsure");
  await expect(lookup(page)).toContainText("fixture-haiku");
  await expect(flash(page, "display/format-messages")).toHaveCount(0);
  await say("render markdown please");
  await expect(flash(page, "display/format-messages")).toBeInViewport();
  await expect(lookup(page)).toContainText("fixture-haiku");
  await expect(lookup(page)).toContainText("Display / Format messages");
  await expect(lookup(page)).toBeInViewport();
  await capture(page, "provider");
  await lookup(page).getByRole("strong").click();
  await expect(lookup(page)).toBeHidden();
  const turns = formTurns(daemon);
  expect(turns).toHaveLength(2);
  for (const { form } of turns) {
    expect(form.fields).toMatchObject([{ id: "destination", type: "enum", value: null }]);
    for (const option of form.fields[0].options) expect(Object.keys(option).sort()).toEqual(["id", "label"]);
  }
  expect(await listener.check()).toBeUndefined();
  expect(submissions).toEqual([]);
  expect(writes).toEqual([]);
});

test("an unavailable Settings provider leaves the sidebar usable without highlighting a control", async ({ dashboard: page, daemon }) => {
  const { say, writes, submissions } = await start(page, daemon);
  // The fixture runner fails this prefix. No fallback runner is enabled here.
  await say("Settings fallback fixture render markdown");
  await expect(lookup(page)).toContainText("Voice lookup unavailable. Use Settings search or the sidebar.");
  expect(formTurns(daemon)).toMatchObject([{ form: { formId: "settings" },
    speech: [{ text: "fallback fixture render markdown" }] }]);
  await expect(page).toHaveURL(/settings\/display/);
  await expect(page.locator(".settings-flash")).toHaveCount(0);
  await capture(page, "unavailable");
  const keyboard = page.getByRole("tab", { name: "Keyboard" });
  await keyboard.click();
  await expect(keyboard).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/settings\/keyboard/);
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
});

async function holdDestination(page: Page) {
  const held = Promise.withResolvers<{ result: unknown; instance: string }>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/voice/forms", async route => {
    if (route.request().postDataJSON().kind !== "take") return route.continue();
    const response = await route.fetch();
    const message = response.ok() ? await response.json() : null;
    if (message?.kind === "destinations") {
      held.resolve({ result: message.result, instance: message.instance });
      await release.promise;
    }
    await route.fulfill({ response });
  });
  return {
    result: held.promise.then(message => message.result),
    async deliver() {
      const { instance } = await held.promise;
      // A discarded result sends no acknowledgement. Observe the dashboard reading
      // this lookup, then let the receive handler and a render finish before asserting.
      const delivery = await page.evaluateHandle(expected => {
        const rendered = Promise.withResolvers<void>();
        const read = Response.prototype.json;
        Response.prototype.json = async function () {
          const body = await read.call(this);
          if (this.url.endsWith("/api/voice/forms") && body?.kind === "destinations" && body.instance === expected) {
            Response.prototype.json = read;
            requestAnimationFrame(() => requestAnimationFrame(() => rendered.resolve()));
          }
          return body;
        };
        return { done: rendered.promise };
      }, instance);
      release.resolve();
      await delivery.evaluate(({ done }) => done);
      await delivery.dispose();
    },
  };
}

test("an open Settings chooser closes when a displayed destination becomes hidden", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "voice-custom-words", true);
  const { say, writes, submissions } = await start(page, daemon);
  // Voice custom words is on by default, so its switch is listed under Advanced.
  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  const words = page.getByRole("button", { name: /^Voice custom words:/ });
  await expect(words).toHaveAttribute("aria-pressed", "true");
  await words.scrollIntoViewIfNeeded();
  const route = page.url();

  await say("Settings vocabulary");
  const chooser = page.getByRole("region", { name: "Voice navigation" });
  await expect(chooser.getByRole("button", { name: /Voice \/ Custom words/ })).toBeVisible();
  await expect(chooser.getByRole("button", { name: /Feature flags \/ Voice custom words/ })).toBeVisible();
  await expect(page.locator(".settings-flash")).toHaveCount(0);
  await capture(page, "chooser-before-hide");

  // The flag itself remains searchable. Do not auto-select the surviving choice.
  await flag(daemon, "voice-custom-words", false);
  await expect(words).toHaveAttribute("aria-pressed", "false");
  await expect(chooser).toBeHidden();
  await expect(page).toHaveURL(route);
  await expect(page.locator(".settings-flash")).toHaveCount(0);
  await capture(page, "chooser-after-hide");
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
});

test("Settings rejects a destination hidden after the daemon matched it", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "voice-custom-words", true);
  const { say, writes, submissions } = await start(page, daemon);
  // Voice custom words is on by default, so its switch is listed under Advanced.
  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  const words = page.getByRole("button", { name: /^Voice custom words:/ });
  await expect(words).toHaveAttribute("aria-pressed", "true");
  const pending = await holdDestination(page);
  await say("Settings custom words");
  expect(await pending.result).toMatchObject({
    status: "match", choices: [{ key: "voice-custom-words", anchor: "voice/custom-words" }],
  });
  // Hide only this control. The Voice category and the lookup stay available.
  await flag(daemon, "voice-custom-words", false);
  await expect(words).toHaveAttribute("aria-pressed", "false");
  await words.scrollIntoViewIfNeeded();
  await expect(page.getByRole("tab", { name: "Voice", exact: true })).toBeVisible();
  await expect(lookup(page).getByRole("button", { name: "Stop lookup" })).toBeVisible();
  await expect(page).toHaveURL(/settings\/feature-flags/);
  await expect(page.locator(".settings-flash")).toHaveCount(0);
  await pending.deliver();
  await expect(lookup(page)).toBeHidden();
  await expect(page).toHaveURL(/settings\/feature-flags/);
  await expect(page.locator(".settings-flash")).toHaveCount(0);
  await capture(page, "hidden-destination");
  expect(writes).toEqual([]);
  expect(submissions).toEqual([]);
});

for (const interrupt of ["navigate", "editor focus", "Stop lookup", "voice-form-fill", "voice"] as const) {
  test(`a slow lookup ignores a late result after interruption by ${interrupt}`, async ({ dashboard: page, daemon }) => {
    const { say, writes, submissions } = await start(page, daemon);
    const editor = page.getByRole("textbox", { name: "Filter feature flags" });
    if (interrupt === "editor focus") {
      await page.goto(daemon.baseURL + "/#/settings/feature-flags");
      await expect(editor).toBeVisible();
    }
    const pending = await holdDestination(page);
    await say("Settings render markdown please");
    expect(await pending.result).toMatchObject({
      status: "match", choices: [{ key: "format-messages", anchor: "display/format-messages" }],
    });
    await expect(lookup(page)).toBeVisible();
    if (interrupt === "navigate") await page.getByRole("tab", { name: "Keyboard" }).click();
    else if (interrupt === "editor focus") await editor.focus();
    else if (interrupt === "Stop lookup") {
      await expect(page).toHaveURL(/settings\/display/);
      await lookup(page).getByRole("button", { name: "Stop lookup" }).click();
    } else await flag(daemon, interrupt, false);
    await expect(lookup(page)).toBeHidden();
    if (interrupt === "Stop lookup") await expect(page).toHaveURL(/settings\/display/);
    await pending.deliver();
    if (interrupt === "voice") {
      await flag(daemon, "voice", true);
      await expect(page.getByRole("tab", { name: "Voice" })).toBeVisible();
    }
    if (interrupt === "editor focus") {
      await expect(page).toHaveURL(/settings\/feature-flags/);
      await expect(editor).toBeFocused();
    } else await expect(page).toHaveURL(interrupt === "navigate" ? /settings\/keyboard/ : /settings\/display/);
    await expect(lookup(page)).toBeHidden();
    await expect(page.locator(".settings-flash")).toHaveCount(0);
    if (interrupt === "Stop lookup") await capture(page, "stopped");
    expect(writes).toEqual([]);
    expect(submissions).toEqual([]);
  });
}

test("the Achievements switch and flag both unregister the word", async ({ dashboard: page, daemon }) => {
  const { say, submissions } = await start(page, daemon);
  const heard = async () => (await api<{ entries: { text: string }[] }>(daemon, "/api/voice/heard"))
    .entries.filter(entry => entry.text === "Achievements").length;
  async function expectOrdinaryRouting() {
    const settledRoute = page.url();
    const before = await heard();
    await say("Achievements");
    await expect.poll(heard).toBe(before + 1);
    await expect(page).toHaveURL(settledRoute);
    await expect(track(page)).toBeHidden();
  }

  await say("Achievements");
  await expect(track(page)).toBeVisible();
  await say("Settings");
  await expect(lookup(page)).toBeVisible();
  await page.getByRole("tab", { name: "Achievements" }).click();
  await expect(lookup(page)).toBeHidden();
  const show = page.getByRole("checkbox", { name: "Show achievements" });
  const hidden = report(page, "achievements", false);
  await show.uncheck();
  await hidden;
  await expectOrdinaryRouting();
  await expect(page).toHaveURL(/settings\/achievements/);
  const back = report(page, "achievements");
  await show.check();
  await back;
  await expect(page).toHaveURL(/settings\/achievements/);
  const removed = report(page, "achievements", false);
  await flag(daemon, "achievements", false);
  await removed;
  await expect(page.getByRole("tab", { name: "Achievements" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Display sections" })).toBeVisible();
  await expectOrdinaryRouting();
  await say("Settings");
  await expect(lookup(page)).toBeVisible();
  expect(formTurns(daemon)).toEqual([]);
  expect(submissions).toEqual([]);
});

test("one dashboard dictates, corrects a fallback, stops, sends once, answers one review and navigates", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1380, height: 1040 });
  const steve = await runningAgent(page, daemon, "Steve");
  const { say, listener, submissions, writes } = await start(page, daemon);
  const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  const task = dispatch.getByPlaceholder("What should this agent do?");
  await page.getByRole("button", { name: "Dispatch" }).click();
  await expectContentClearsBorder(dispatch);
  await expect(task).toBeFocused();
  await say("Settings format messages");
  await expect(task).toHaveValue("Settings format messages");
  await task.fill("");
  const ready = report(page, "settings");
  await page.keyboard.press("Escape");
  await ready;
  writeFileSync(join(daemon.home, "form-fallback"), "");
  await say("Dispatch fallback fixture label it auth");
  await expectContentClearsBorder(dispatch);
  await expect.poll(() => existsSync(join(daemon.home, "form-codex-turn"))).toBe(true);
  await task.fill("Fix the login timeout");
  releaseTurn(daemon);
  await expect(dispatch.getByPlaceholder("e.g. bug, infra")).toHaveValue("auth");
  await expect(task).toHaveValue("Fix the login timeout");
  await expect(dispatch.getByRole("status", { name: "Voice form fill" })).toContainText("luna");
  await dispatch.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  const countdown = dispatch.getByRole("status", { name: "Dispatch voice submission" });
  await say("submission fixture Fix the login timeout and send it");
  await expect(countdown).toContainText("Dispatch now in");
  await say("stop");
  await expect(countdown).toContainText("Voice submission stopped");
  expect(submissions).toEqual([]);
  const posted = page.waitForResponse(r => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await say("send it");
  const launched = await posted;
  expect(launched.ok()).toBe(true);
  expect(launched.request().postDataJSON().intent).toBe("Fix the login timeout");
  await expect(dispatch).toBeHidden();

  // Dispatch changes the roster and revokes the previous listener revision.
  // Let the launched session join before obtaining the directive for Inbox.
  const launchedTask = await launched.json();
  await expect.poll(async () => {
    const sessions = await api<Session[]>(daemon, "/api/sessions");
    const session = sessions.find(s => s.task?.id === launchedTask.id);
    return session?.agentSessionId && session.state;
  }).toBe("idle");
  const inboxReady = report(page, "inbox");
  const untouched = await postCachePlan(daemon, steve);
  await inboxReady;
  const response = await fetch(daemon.baseURL + "/mcp/reviews", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ kind: "input", env: {}, cwd: steve.cwd, sessionId: steve.id, title: "Release name", body: "Release name" }) });
  expect(response.ok).toBe(true);
  const { id } = await response.json();
  await expect(page.getByRole("button", { name: "2 to answer" })).toBeVisible();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await listener.phrase("Inbox winter release");
  await expectContentClearsBorder(inbox);
  await inbox.getByRole("region", { name: "Choose a voice form" }).getByRole("button", { name: /Release name/ }).click();
  await expect(inbox.getByPlaceholder("Your answer…")).toHaveValue("winter release");
  const answered = page.waitForResponse(r => r.url().endsWith("/reviews/" + id + "/resolve"));
  await listener.phrase("submit");
  expect((await answered).ok()).toBe(true);
  await expect(inbox.getByRole("status", { name: "Voice form fill" })).toBeHidden();
  const restored = report(page, "settings");
  await page.keyboard.press("Escape");
  await restored;
  await listener.phrase("Settings format messages");
  await expect(flash(page, "display/format-messages")).toBeVisible();
  await listener.phrase("Achievements");
  await expect(track(page)).toBeVisible();
  expect(submissions).toEqual(["/api/tasks", "/api/reviews/" + id + "/resolve"]);
  expect(await api(daemon, "/api/reviews/" + id)).toMatchObject({ response: "winter release" });
  expect(await api(daemon, "/api/reviews/" + untouched)).toMatchObject({ status: "pending" });
  expect(await api(daemon, "/api/tasks")).toHaveLength(2);
  expect(await api(daemon, "/api/voice/heard")).toMatchObject({ entries: [] });
  expect(writes).toEqual([]);
});

test("disabling the preview mid-lookup preserves editor dictation and the original Inbox shortcut", async ({ dashboard: page, daemon }) => {
  const steve = await runningAgent(page, daemon, "Steve");
  const pending = await postCachePlan(daemon, steve);
  const { say, listener, writes, submissions } = await start(page, daemon);
  await say("Settings");
  await expect(lookup(page)).toBeVisible();
  const off = report(page, "settings", false);
  await flag(daemon, "voice-form-fill", false);
  await off;
  await expect(lookup(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const editor = dialog.getByPlaceholder("What should this agent do?");
  await expect(editor).toBeFocused();
  await listener.phrase("Achievements");
  await expect(editor).toHaveValue("Achievements");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await listener.phrase("Inbox");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  await expect(inbox.getByRole("option", { name: /Cache layer plan/ })).toBeVisible();
  expect(await api(daemon, "/api/reviews/" + pending)).toMatchObject({ status: "pending" });
  expect(formTurns(daemon)).toEqual([]);
  expect(submissions).toEqual([]);
  expect(writes).toEqual([]);
});
