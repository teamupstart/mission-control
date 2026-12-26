import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { activityListener, formTurns, releaseTurn } from "../fixtures/voice-form.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { voiceToken } from "../fixtures/voice.ts";
import { api, finalBundle } from "../fixtures/final-bundle.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { armedClicks, pretendToBeTheDesktopApp, storedDecisionVerified } from "../fixtures/desktop-decision-bridge.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { ReviewItem, Session } from "../../src/shared/types.ts";
import { VOICE_FORM_CLAIM_HEADER } from "../../src/shared/voice-form-targets.ts";

test.beforeEach(async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await page.setViewportSize({ width: 1380, height: 1000 });
});

async function capture(dialog: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-form-inbox");
  mkdirSync(dir, { recursive: true });
  await dialog.screenshot({ path: join(dir, name + ".png") });
}

async function start(page: Page, daemon: DaemonHandle, legacy = false) {
  const offered = page.waitForResponse(r => r.ok() && r.url().endsWith("/api/voice/open-cards") &&
    r.request().postDataJSON().formTargets?.includes("inbox"));
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-card-fill", enabled: legacy }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-form-fill", enabled: true }, "PUT");
  const listener = await activityListener(daemon);
  await offered;
  const posts: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/resolve")) posts.push(request.url());
  });
  let first = true;
  const say = async (text: string) => {
    if (!first) await listener.nextCapture();
    first = false;
    await listener.final(text);
  };
  const dialog = page.getByRole("dialog", { name: "Attention inbox" });
  return { dialog, say, posts, listener, status: dialog.getByRole("status", { name: "Voice form fill" }),
    submission: dialog.getByRole("status", { name: "Inbox voice submission" }) };
}

async function ask(daemon: DaemonHandle, session: Session, title: string, fields = {}) {
  const result = await fetch(daemon.baseURL + "/mcp/reviews", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ kind: "input", env: {}, cwd: session.cwd, sessionId: session.id, title, body: title, ...fields }) });
  expect(result.ok, await result.clone().text()).toBe(true);
  return (await result.json()).id as string;
}

const review = (daemon: DaemonHandle, id: string) => api<ReviewItem>(daemon, "/api/reviews/" + id);
const resolved = (page: Page, id: string) => page.waitForResponse(r => r.url().endsWith("/reviews/" + id + "/resolve"));

test("automatic rows wait for a choice, spoken selection drains only the selected input and never the next row", async ({ dashboard: page, daemon }) => {
  const steve = await runningAgent(page, daemon, "Steve");
  const luna = await runningAgent(page, daemon, "Luna");
  const first = await ask(daemon, steve, "First private question");
  const second = await ask(daemon, luna, "Second release question");
  await ask(daemon, steve, "Third private question");
  const { dialog, say, posts, status, submission } = await start(page, daemon, true);
  await say("Inbox slow release candidate");
  await expectContentClearsBorder(dialog);
  const chooser = dialog.getByRole("region", { name: "Choose a voice form" });
  const button = chooser.getByRole("button", { name: /Second release question/ });
  await expect(button).toBeVisible();
  await expect(button).toHaveAccessibleDescription("Use your spoken answer for this form");
  await expect(chooser.getByRole("button", { name: "Cancel voice fill" }))
    .toHaveAccessibleDescription("Discard the pending speech and keep Inbox open");
  expect(formTurns(daemon)).toHaveLength(0);
  await capture(dialog, "chooser");
  await say("Choose form " + (await button.innerText()).split(".")[0]);
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  expect(JSON.stringify(formTurns(daemon))).not.toContain("private question");
  await say("send it");
  await expect(submission).toContainText("Waiting for the last phrase");
  const sent = resolved(page, second);
  releaseTurn(daemon);
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().headers()[VOICE_FORM_CLAIM_HEADER]).toBeTruthy();
  expect(response.request().postDataJSON().voiceSubmitId).toBeUndefined();
  expect((await review(daemon, second)).response).toBe("slow release candidate");
  await expect(status).toBeHidden();
  await expect(dialog.getByPlaceholder("Your answer…")).toHaveValue("");
  await say("Inbox");
  await expect(chooser).toBeVisible();
  await chooser.getByRole("button", { name: "Cancel voice fill" }).click();
  await expect(chooser).toBeHidden();
  expect((await review(daemon, first)).status).toBe("pending");
  expect(posts).toHaveLength(1);
});

test("keyboard selection, local multi-select correction, Other and typed notes survive a slow turn", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  await ask(daemon, session, "Leave this alone");
  const id = await ask(daemon, session, "Storage plan", { kind: "plan-decisions", decisions: [
    { id: "db", question: "Which storage?", allowOther: true, options: [{ id: "cloud", label: "Cloud" }] },
    { id: "tools", question: "Which tools?", multiSelect: true, options: ["Build", "Test", "Ship"].map(label => ({ id: label, label })) },
  ] });
  // This test covers the legacy two-field (Other + Note) layout when inbox-direct-answers is off;
  // the next test covers the default-on unified textarea.
  const flagOff = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "inbox-direct-answers", enabled: false }),
  });
  expect(flagOff.ok, await flagOff.text()).toBe(true);
  const { dialog, say, posts, status } = await start(page, daemon);
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("option", { name: /Storage plan/ }).press("Enter");
  await say("Inbox second one A C");
  await expect(status).toContainText("Local shortcut");
  await expect(dialog.getByRole("checkbox", { name: /Build/ })).toBeChecked();
  await say("second one B C");
  await expect(dialog.getByRole("checkbox", { name: /Test/ })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: /Build/ })).not.toBeChecked();
  expect(formTurns(daemon)).toHaveLength(0);
  await say("slow other answer");
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  const note = dialog.getByRole("textbox", { name: /Note to the agent: Which storage/ });
  await note.fill("Typed correction");
  releaseTurn(daemon);
  await expect(dialog.getByPlaceholder("Other answer, or add context…")).toHaveValue("Local disk");
  await expect(note).toHaveValue("Typed correction");
  await page.setViewportSize({ width: 560, height: 1050 });
  await capture(dialog, "narrow");
  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().voiceSubmitId).toBeTruthy();
  expect((await review(daemon, id)).selections).toEqual([
    { decisionId: "db", selected: [], other: "Local disk", note: "Typed correction" },
    { decisionId: "tools", selected: ["Test", "Ship"], other: null },
  ]);
  expect(posts).toHaveLength(1);
});

test("a manual edit to the unified textarea wins over a delayed voice update to the same field", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const id = await ask(daemon, session, "Storage plan", { kind: "plan-decisions", decisions: [
    { id: "db", question: "Which storage?", allowOther: true, options: [{ id: "cloud", label: "Cloud" }] },
    { id: "tools", question: "Which tools?", multiSelect: true, options: ["Build", "Test", "Ship"].map(label => ({ id: label, label })) },
  ] });
  const { dialog, say, posts, status, submission } = await start(page, daemon);
  await say("Inbox second one B C");
  await expectContentClearsBorder(dialog);
  await expect(status).toContainText("Local shortcut");
  await expect(dialog.getByRole("checkbox", { name: /Test/ })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: /Ship/ })).toBeChecked();

  // With one decision selected and the other holding only whitespace, spoken Submit must be
  // refused and leave the review pending with zero resolve requests.
  const storageBox = dialog.getByRole("textbox", { name: /Your answer: Which storage/ });
  const whitespaceEdit = page.waitForResponse(r => r.url().endsWith("/api/voice/forms") &&
    r.request().postDataJSON()?.kind === "edit");
  await storageBox.fill("   \n\t  ");
  await whitespaceEdit;
  await dialog.getByRole("checkbox", { name: /Test/ }).focus();
  await say("submit");
  await expect(submission).toContainText("Voice submission could not be verified");
  expect(posts).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");

  // Start a slow voice update targeting `other.db` ("Local disk"), then manually edit the same
  // storage textarea before releasing the delayed update.
  await say("slow other answer");
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  await storageBox.fill("Manual local NVMe");
  await expect(status).not.toContainText("fixture-haiku");
  releaseTurn(daemon);

  // Wait until the open form processes the delayed provider response (status switches from
  // "Local shortcut" to the provider model) before asserting the manual text survived.
  await expect(status).toContainText("fixture-haiku");
  await expect(storageBox).toHaveValue("Manual local NVMe");
  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect((await review(daemon, id)).selections).toEqual([
    { decisionId: "db", selected: [], other: "Manual local NVMe" },
    { decisionId: "tools", selected: ["Test", "Ship"], other: null },
  ]);
  expect(posts).toHaveLength(1);
});

test("spoken select commands apply locally to the Inbox checkbox draft", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const title = "Which checks should run?";
  const options = ["Build", "Lint", "Typecheck", "Smoke"];
  const id = await ask(daemon, session, title, { decisions: [{ id: "checks", question: title, multiSelect: true,
    allowOther: true, options: options.map(label => ({ id: label, label })) }] });
  const { dialog, say, status } = await start(page, daemon);

  await say("Inbox select A B C D");
  await expectContentClearsBorder(dialog);
  await expect(status).toContainText("Local shortcut");
  for (const label of options) await expect(dialog.getByRole("checkbox", { name: new RegExp(label) })).toBeChecked();

  await say("select D and B");
  for (const label of options) {
    await expect(dialog.getByRole("checkbox", { name: new RegExp(label) })).toBeChecked({ checked: label === "Lint" || label === "Smoke" });
  }
  await expect(dialog.getByRole("textbox", { name: /^Optional context/ })).toHaveValue("");
  expect(formTurns(daemon)).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  await capture(dialog, "checkbox-question-shortcut");

  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect((await review(daemon, id)).selections).toEqual([{ decisionId: "checks", selected: ["Lint", "Smoke"], other: null }]);
});

test("an unavailable badge in a spoken Inbox checkbox command leaves the draft unchanged", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const title = "Which checks should run?";
  const options = ["Build", "Lint", "Typecheck", "Smoke"];
  const id = await ask(daemon, session, title, { decisions: [{ id: "checks", question: title, multiSelect: true,
    allowOther: true, options: options.map(label => ({ id: label, label })) }] });
  const { dialog, say, status } = await start(page, daemon);
  await say("Inbox select B D");
  await expectContentClearsBorder(dialog);
  const group = dialog.getByRole("group", { name: title });
  const lint = group.getByRole("checkbox", { name: /Lint/ });
  await expect(lint).toBeChecked();
  await expect(group.getByRole("checkbox", { name: /Smoke/ })).toBeChecked();
  const other = group.getByRole("textbox", { name: /^Optional context/ });
  await other.fill("Run on the release branch");
  await lint.focus();

  await say("select A E");
  await expect(status).toContainText("Local shortcut");
  await expect(status).toContainText("Check the highlighted answer before sending.");
  await expect(group).toHaveAttribute("data-voice-unsure", "true");
  for (const label of options) {
    await expect(group.getByRole("checkbox", { name: new RegExp(label) })).toBeChecked({ checked: label === "Lint" || label === "Smoke" });
  }
  await expect(other).toHaveValue("Run on the release branch");
  expect(formTurns(daemon)).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  await capture(dialog, "checkbox-question-unavailable-badge");
});

test("an exact Inbox radio label can look like a checkbox command", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const title = "Which preset should run?";
  const id = await ask(daemon, session, title, { decisions: [{ id: "preset", question: title, allowOther: true, options: [
    { id: "named-preset", label: "Select A B" }, { id: "default-preset", label: "Keep defaults" },
  ] }] });
  const { dialog, say, status } = await start(page, daemon);

  await say("Inbox select A B");
  await expectContentClearsBorder(dialog);
  await expect(status).toContainText("Local shortcut");
  await expect(dialog.getByRole("radio", { name: /Select A B/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /Keep defaults/ })).not.toBeChecked();
  await expect(dialog.getByRole("textbox", { name: /^Optional context/ })).toHaveValue("");
  expect(formTurns(daemon)).toHaveLength(0);
  await capture(dialog, "radio-question-exact-label");

  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect((await review(daemon, id)).selections).toEqual([{ decisionId: "preset", selected: ["named-preset"], other: null }]);
});

test("a local badge correction keeps the withdrawn preview out of the next provider turn", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const id = await ask(daemon, session, "Storage plan", { kind: "plan-decisions", decisions: [
    { id: "layout", question: "Which layout?", options: [{ id: "left", label: "B" }, { id: "right", label: "A" }] },
    { id: "db", question: "Which storage?", allowOther: true, options: [{ id: "cloud", label: "Cloud" }] },
  ] });
  const { dialog, listener, say, status, posts } = await start(page, daemon);
  await listener.activity("words", "Inbox slow use the right layout");
  await listener.activity("pause");
  await expectContentClearsBorder(dialog);
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  await say("Inbox first one A");
  await expect(status).toContainText("Local shortcut");
  releaseTurn(daemon);
  await say("other answer");
  await expect(dialog.getByPlaceholder("Type your own answer directly, or pick an option above…")).toHaveValue("Local disk");
  expect(formTurns(daemon).map(turn => turn.speech)).toEqual([
    [{ sequence: 0, status: "new", text: "slow use the right layout" }],
    [{ sequence: 2, status: "new", text: "other answer" }],
  ]);
  await expect(dialog.getByRole("radio").first()).toBeChecked();
  await capture(dialog, "correction");
  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().selections).toEqual([
    { decisionId: "layout", selected: ["left"], other: null },
    { decisionId: "db", selected: [], other: "Local disk" },
  ]);
  expect(posts).toHaveLength(1);
});

test("final approval has a stoppable countdown and explicit, reversible future approval", async ({ dashboard: page, daemon }) => {
  const { save, ask } = await finalBundle(daemon);
  const first = await save(0, "Documentation plan");
  const { id } = await ask(first.manifest.planId, 1);
  const { dialog, say, posts, listener, status, submission } = await start(page, daemon);
  const label = "Approve all future bundles for this task";
  await say("Inbox");
  await expectContentClearsBorder(dialog);
  await expect(status).toBeVisible();
  const future = dialog.getByRole("checkbox", { name: label });
  const approve = dialog.getByRole("radio", { name: "Approve final bundle" });
  await say(label);
  await expect(future).toBeChecked();
  await expect(status).toContainText("Future bundles checked");
  await expect(approve).not.toBeChecked();
  await say(label);
  await expect(future).toBeChecked();
  await capture(dialog, "standing");
  await future.uncheck();
  expect(formTurns(daemon)).toHaveLength(0);
  await say("approve this bundle and send it");
  await expect(submission).toContainText(/in [12] seconds?/);
  const stoppedCheck = await listener.check();
  expect(stoppedCheck).toBeDefined();
  await expect(future).not.toBeChecked();
  await capture(dialog, "countdown");
  await say("stop");
  await expect(submission).toContainText("stopped");
  // The listener waits for this attempt's original deadline before reporting coverage.
  expect(await listener.acknowledge(stoppedCheck!)).toBe(false);
  expect(posts).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  await say("approve this bundle and send it");
  await expect(submission).toContainText(/in [12] seconds?/);
  const beforeFutureApproval = await listener.check();
  expect(beforeFutureApproval).toBeDefined();
  expect(beforeFutureApproval!.id).not.toBe(stoppedCheck!.id);
  await say(label);
  await expect(future).toBeChecked();
  await expect(submission).toBeHidden();
  expect(await listener.acknowledge(beforeFutureApproval!)).toBe(false);
  expect(posts).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  await say("approve this bundle and send it");
  await expect(submission).toContainText(/in [12] seconds?/);
  const check = await listener.check();
  const sent = resolved(page, id);
  expect(await listener.acknowledge(check!)).toBe(true);
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().approveFutureBundles).toBe(true);
  expect(posts).toHaveLength(1);
  await save(1, "Revised documentation", first.manifest.planId);
  const next = await ask(first.manifest.planId, 2);
  expect((await review(daemon, next.id)).resolvedBy).toBe("standing-approval");
});

test("clicking Stop voice submission cancels the Inbox countdown and keeps the approval draft", async ({ dashboard: page, daemon }) => {
  const { save, ask } = await finalBundle(daemon);
  const plan = await save(0, "Documentation plan");
  const { id } = await ask(plan.manifest.planId, 1);
  const { dialog, say, posts, listener, submission } = await start(page, daemon);
  await say("Inbox");
  await expectContentClearsBorder(dialog);
  const approve = dialog.getByRole("radio", { name: "Approve final bundle" });
  await say("approve this bundle and send it");
  await expect(submission).toContainText(/in [12] seconds?/);
  await expect(approve).toBeChecked();
  const check = await listener.check();
  expect(check).toBeDefined();
  await dialog.getByRole("button", { name: "Stop voice submission" }).click();
  await expect(submission).toContainText("stopped");

  // Report coverage at the original deadline without starting another capture.
  expect(await listener.acknowledge(check!)).toBe(false);
  expect(posts).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  await expect(approve).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Approve all future bundles for this task" })).not.toBeChecked();
  await capture(dialog, "stopped");
});

test("manually clearing spoken future approval lets voice approve only the current bundle", async ({ dashboard: page, daemon }) => {
  const { save, ask } = await finalBundle(daemon);
  const first = await save(0, "Documentation plan");
  const { id } = await ask(first.manifest.planId, 1);
  const { dialog, say, posts, listener, status, submission } = await start(page, daemon);
  await say("Inbox");
  await expectContentClearsBorder(dialog);
  await expect(status).toBeVisible();
  const label = "Approve all future bundles for this task";
  const future = dialog.getByRole("checkbox", { name: label });
  await say(label);
  await expect(future).toBeChecked();
  await future.uncheck();
  await expect(future).not.toBeChecked();

  await say("approve this bundle and send it");
  await expect(submission).toContainText(/in [12] seconds?/);
  const check = await listener.check();
  expect(check).toBeDefined();
  const sent = resolved(page, id);
  expect(await listener.acknowledge(check!)).toBe(true);
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().approveFutureBundles).toBe(false);
  expect(await review(daemon, id)).toMatchObject({
    status: "answered", resolvedBy: "human",
    selections: [{ decisionId: "approve-final-bundle", selected: ["approve"] }],
  });

  await save(1, "Revised documentation", first.manifest.planId);
  const next = await ask(first.manifest.planId, 2);
  expect(await review(daemon, next.id)).toMatchObject({ status: "pending", resolvedBy: null });
  expect(posts).toHaveLength(1);
});

test("a live claim for the current bundle rejects added future approval on the first resolve", async ({ dashboard: page, daemon }) => {
  const { save, ask } = await finalBundle(daemon);
  const plan = await save(0, "Documentation plan");
  const { id } = await ask(plan.manifest.planId, 1);
  const { dialog, say, posts } = await start(page, daemon);
  await say("Inbox approve this bundle");
  await expectContentClearsBorder(dialog);
  await expect(dialog.getByRole("radio", { name: "Approve final bundle" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Approve all future bundles for this task" })).not.toBeChecked();

  // Keep the real claim, plan token and current answer. Change only the consent bit in transit.
  await page.route("**/api/reviews/" + id + "/resolve", async route => {
    const request = route.request();
    const body = request.postDataJSON();
    expect(request.headers()[VOICE_FORM_CLAIM_HEADER]).toBeTruthy();
    expect(body.voiceSubmitId).toBeTruthy();
    expect(body.approveFutureBundles).toBe(false);
    await route.continue({ postData: JSON.stringify({ ...body, approveFutureBundles: true }) });
  }, { times: 1 });
  const sent = resolved(page, id);
  await say("submit");
  const response = await sent;
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({ error: "This voice answer is no longer available." });
  expect(posts).toHaveLength(1);
  expect((await review(daemon, id)).status).toBe("pending");
});

test("a withdrawn plan's pending send cannot submit its revision or carry the draft to it", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const plan = { kind: "plan-decisions", asyncCapable: true, decisions: [
    { id: "db", question: "Which storage?", allowOther: true, options: [{ id: "cloud", label: "Cloud" }] },
  ] };
  const id = await ask(daemon, session, "Storage request", plan);
  const { dialog, say, status, submission, posts } = await start(page, daemon);
  await say("Inbox slow other answer");
  await expectContentClearsBorder(dialog);
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  await say("submit");
  await expect(submission).toContainText("Waiting for the last phrase");
  const replacement = await ask(daemon, session, "Updated request", { ...plan, revises: id });
  await expect(status).toBeHidden();
  await expect(dialog.getByText("Revision 2", { exact: true }).first()).toBeVisible();
  releaseTurn(daemon);
  await expect(dialog.getByPlaceholder("Type your own answer directly, or pick an option above…")).toHaveValue("");
  expect((await review(daemon, replacement)).status).toBe("pending");
  expect(posts).toHaveLength(0);
});

test("a required desktop workflow decision stays pending and keeps the draft after refusal", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Steve");
  const id = await ask(daemon, session, "Allow this change?", { snoozable: true, workflowDecisionEligible: true });
  const { dialog, say, posts } = await start(page, daemon);
  await say("Inbox allow this update");
  await expectContentClearsBorder(dialog);
  const answer = dialog.getByPlaceholder("Your answer…");
  await expect(answer).toHaveValue("allow this update");
  const sent = resolved(page, id);
  await say("send it");
  expect((await sent).status()).toBe(403);
  await expect(dialog.getByRole("alert")).toContainText("desktop app");
  await expect(answer).toHaveValue("allow this update");
  await expect(dialog.getByRole("button", { name: "Send answer to session only" })).toHaveCount(0);
  expect((await review(daemon, id)).status).toBe("pending");
  expect(posts).toHaveLength(1);
});

test("a spoken answer is refused on the card, before any request, when the daemon cannot confirm it", async ({ dashboard: page, daemon }) => {
  // The desktop bridge is a stub and this fixture daemon is standalone, so it reports that it cannot
  // confirm a click, as the background service does.
  await pretendToBeTheDesktopApp(page);
  const session = await runningAgent(page, daemon, "Steve");
  const id = await ask(daemon, session, "Allow this change?", { snoozable: true, workflowDecisionEligible: true });
  const { dialog, say, posts } = await start(page, daemon);
  await say("Inbox allow this update");
  const answer = dialog.getByPlaceholder("Your answer…");
  await expect(answer).toHaveValue("allow this update");
  // The card says so before anything is spoken to send: a spoken answer is not sent in this state.
  const note = dialog.getByRole("note");
  await expect(note).toContainText("not recorded as a workflow decision");
  await expect(note).toContainText("A spoken answer is not sent while this daemon cannot confirm it");

  await say("send it");
  // Refused on the card before any request: the daemon already said it cannot confirm a click, so a
  // spoken send could only be refused, and nothing is sent, armed or left half-submitted.
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("A spoken answer cannot be sent while this daemon cannot confirm a workflow decision");
  await expect(alert).toContainText("nothing was sent");
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
  expect(posts).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);
  await expect(dialog.getByRole("button", { name: "Send answer to session only" })).toHaveCount(0);
  await expect(answer).toHaveValue("allow this update");
  expect((await review(daemon, id)).status).toBe("pending");
  await capture(dialog, "spoken-refusal-before-any-request");

  // The refused words stay in the field, and the button sends them session-only in one step.
  const typed = resolved(page, id);
  await dialog.getByRole("button", { name: "Send answer", exact: true }).click();
  const delivered = await typed;
  expect(delivered.status()).toBe(200);
  expect(delivered.request().postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect(await armedClicks(page)).toBe(0);
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "allow this update" });
  expect(storedDecisionVerified(daemon, id)).toBe(false);
});

test("a spoken send is held while the daemon's answer is pending, then refused on the card", async ({ dashboard: page, daemon }) => {
  // The stub arms only during a trusted click, as the desktop shell does: a spoken send is not one.
  await pretendToBeTheDesktopApp(page, { armOnlyDuringClick: true });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await ask(daemon, session, "Allow this change?", { snoozable: true, workflowDecisionEligible: true });
  const { dialog, say, posts } = await start(page, daemon);
  await say("Inbox allow this update");
  const answer = dialog.getByPlaceholder("Your answer…");
  await expect(answer).toHaveValue("allow this update");
  const send = dialog.getByRole("button", { name: "Send answer", exact: true });
  await expect(send).toBeEnabled();

  // A window regaining focus starts a new read, and the daemon's answer to it is held. The voice
  // form's "send it" is only available while this button is, so the spoken send is held with it.
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  await page.route("**/api/health", async (route) => { await gate; await route.continue().catch(() => undefined); });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(send).toBeDisabled();
  await say("send it");
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
  expect(posts).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);
  await expect(answer).toHaveValue("allow this update");
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Once the daemon has answered, the spoken send is available again and the card refuses it. The
  // card reports the re-enabled action to the voice router, and a "send it" that arrives before the
  // router has applied that report is dropped, so wait for the report to be acknowledged first.
  const reported = page.waitForResponse((response) =>
    response.url().endsWith("/api/voice/forms") && response.request().postDataJSON()?.kind === "edit");
  release();
  await expect(send).toBeEnabled();
  await reported;
  await say("send it");
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("A spoken answer cannot be sent while this daemon cannot confirm a workflow decision");
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
  expect(posts).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);
  await expect(answer).toHaveValue("allow this update");
  expect((await review(daemon, id)).status).toBe("pending");
  await capture(dialog, "spoken-send-held-then-refused");
});

test("a spoken send is stopped before any request when the daemon's answer is re-read during its claim", async ({ dashboard: page, daemon }) => {
  // The desktop bridge arms only during a trusted click, as the shell does.
  await pretendToBeTheDesktopApp(page, { armOnlyDuringClick: true });
  // The daemon says it can confirm a click at first. The test changes that answer while the spoken
  // send is waiting on its claim, which is when the closure that started the send holds the old one.
  let linked = true;
  await page.route("**/api/health", async (route) => {
    const body = await (await route.fetch()).json() as Record<string, unknown>;
    await route.fulfill({ json: { ...body, workflowDecisionChannel: linked } });
  });
  let claimHeld = false;
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>((done) => { releaseClaim = done; });
  await page.route("**/api/voice/forms", async (route) => {
    if (route.request().postDataJSON()?.kind !== "claim") return route.continue();
    claimHeld = true;
    await claimGate;
    await route.continue().catch(() => undefined);
  });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await ask(daemon, session, "Allow this change?", { snoozable: true, workflowDecisionEligible: true });
  const { dialog, say, posts } = await start(page, daemon);
  await say("Inbox allow this update");
  const answer = dialog.getByPlaceholder("Your answer…");
  await expect(answer).toHaveValue("allow this update");
  const send = dialog.getByRole("button", { name: "Send answer", exact: true });
  await expect(send).toBeEnabled();
  await expect(dialog.getByRole("note")).toHaveCount(0);

  await say("send it");
  await expect.poll(() => claimHeld).toBe(true);
  linked = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // The new answer has landed and the hold is over before the claim comes back.
  await expect(dialog.getByRole("note")).toContainText("not recorded as a workflow decision");
  await expect(send).toBeEnabled();
  releaseClaim();

  // Every read holds the Send button, which changes what the voice form offers, so the form stops
  // the spoken send itself: the stale closure that started it never reaches `resolve`.
  await expect(dialog.getByText("Voice submission stopped. Your draft is still open.")).toBeVisible();
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
  expect(posts).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(answer).toHaveValue("allow this update");
  expect((await review(daemon, id)).status).toBe("pending");
});

test("manual row selection sends the spoken radio choice once and leaves the other question pending", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Luna");
  const other = await ask(daemon, session, "Another question");
  const id = await ask(daemon, session, "Allow the preview?", { decisions: [
    { id: "q", question: "Allow the preview?", options: [{ id: "yes", label: "Allow" }, { id: "no", label: "Deny" }] },
  ] });
  const { dialog, say, status, posts } = await start(page, daemon, true);
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("option", { name: /Allow the preview/ }).click();
  await say("Inbox option B");
  await expect(status).toContainText("Local shortcut");
  await expect(dialog.getByRole("radio", { name: /Deny/ })).toBeChecked();
  const sent = resolved(page, id);
  await say("submit");
  const result = await sent;
  expect(result.ok(), await result.text()).toBe(true);
  const data = result.request().postDataJSON();
  expect(data.voiceSubmitId).toBeUndefined();
  expect(data.selections).toEqual([{ decisionId: "q", selected: ["no"], other: null }]);
  expect((await review(daemon, other)).status).toBe("pending");
  expect(posts).toHaveLength(1);
});

test("disabled plan voice leaves the sole input eligible, and editing cancels its countdown", async ({ dashboard: page, daemon }) => {
  const session = await runningAgent(page, daemon, "Steve");
  const plan = await ask(daemon, session, "Private plan", { kind: "plan-decisions", decisions: [
    { id: "db", question: "Storage?", options: [{ id: "disk", label: "Disk" }] },
  ] });
  const id = await ask(daemon, session, "Release name");
  await api(daemon, "/api/voice/config", { planFormsByVoice: false }, "PUT");
  const { dialog, say, listener, submission, posts } = await start(page, daemon);
  await say("Inbox January build and send it");
  await expectContentClearsBorder(dialog);
  await expect(submission).toContainText(/in [12] seconds?/);
  const answer = dialog.getByPlaceholder("Your answer…");
  await expect(answer).toHaveValue("January build");
  const beforeEdit = await listener.check();
  expect(beforeEdit).toBeDefined();
  await answer.fill("February build");
  await expect(submission).toContainText("stopped");
  expect(await listener.acknowledge(beforeEdit!)).toBe(false);
  expect(posts).toHaveLength(0);
  expect((await review(daemon, id)).status).toBe("pending");
  const sent = resolved(page, id);
  await say("send answer");
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect((await review(daemon, id)).response).toBe("February build");
  expect((await review(daemon, plan)).status).toBe("pending");
  expect(posts).toHaveLength(1);
});
