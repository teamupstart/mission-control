import { seedRepo } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/test.ts";
import { pinSidebarTourLinks } from "../fixtures/tours.ts";
import { captureCard, expectCardGeometry, readTranscriptWithKeyboard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say, voiceToken } from "../fixtures/voice.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { Session } from "../../src/shared/types.ts";

test("Sidekick goes straight to the running session sharing the stopped resident's name", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await runningAgent(page, daemon, "Sidekick");
  await say(daemon, "Sidekick, check the receipt");
  const card = page.getByRole("status").filter({ hasText: "check the receipt" });
  await expect(card.getByRole("button", { name: "Send now" })).toBeVisible();
  await captureCard(card, "sidekick-shared-name");
  await card.getByRole("button", { name: "Send now" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Sent to Sidekick" })).toBeVisible();
});

test("resolve roster rows by click and speech, cancel a split and identify a mention", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  for (const name of ["Steve", "Will"]) await runningAgent(page, daemon, name);
  const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
  for (const pick of ["click", "speech"]) {
    await say(daemon, "Steven ask Will about the deployment");
    await expect(unsure.getByRole("button", { name: /Steve/ })).toContainText("Steve on builds");
    await expect(unsure.getByRole("button", { name: /Will/ })).toBeVisible();
    await expect(unsure.getByRole("button", { name: /Will/ })).toHaveAccessibleDescription("Choose Will for this message");
    await expect(unsure.getByRole("button", { name: "Cancel" })).toHaveAccessibleDescription("Cancel pending voice delivery");
    await expectCardGeometry(unsure, "routing-exceptions", "#b .is-unsure");
    await captureCard(unsure, "unsure");
    if (pick === "click") await unsure.getByRole("button", { name: /Steve/ }).click();
    else await say(daemon, "Will");
    const card = page.getByRole("status").filter({ hasText: pick === "click" ? "Will is mentioned" : "Two messages" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("about the deployment");
    await captureCard(card, pick === "click" ? "mention" : "split");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card).toHaveCount(0);
  }
});

test("the bottom-right queued receipt fits on one line", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const sidekick = await runningAgent(page, daemon, "Sidekick");
  const session = daemon.baseURL + "/api/sessions/" + encodeURIComponent(sidekick.id);
  expect((await page.request.post(session + "/send", { data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" } })).ok()).toBe(true);
  await say(daemon, "Sidekick, check the receipt");
  await page.getByRole("status").filter({ hasText: "check the receipt" }).getByRole("button", { name: "Send now" }).click();
  const card = page.locator(".voice-card-stack").getByRole("status").filter({ hasText: /Queued behind .*Sidekick.*’s current turn/ });
  await expect(card).toBeVisible();
  const message = card.getByText(/Queued behind .*Sidekick.*’s current turn/);
  const { lineHeight, textHeight, textFits } = await message.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return {
      lineHeight: parseFloat(getComputedStyle(element).lineHeight),
      textHeight: text.height,
      textFits: text.left >= bounds.left && text.right <= bounds.right,
    };
  });
  await captureCard(card, "queued-behind-bottom-right");
  expect(textHeight).toBeLessThanOrEqual(lineHeight);
  expect(textFits).toBe(true);
});

test("a queued message gets a fresh visible interval when its receipt changes to Sent", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const session = daemon.baseURL + "/api/sessions/" + encodeURIComponent(steve.id);
  expect((await page.request.post(session + "/send", { data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" } })).ok()).toBe(true);
  await say(daemon, "Steve, check the receipt");
  const card = page.getByRole("status").filter({ hasText: "Steve" });
  await card.getByRole("button", { name: "Send now" }).click();
  await expect(card).toContainText("Queued behind Steve");
  // Use the browser's real animation clock. The old queued interval must end during the new reading interval.
  await page.waitForTimeout(4000);
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
  await expect(card).toContainText("Sent to Steve");
  await page.waitForTimeout(5500);
  await expect(card).toHaveCSS("opacity", "1", { timeout: 1000 });
  await captureCard(card, "sent-after-queue");
  await expect(card).toHaveCount(0, { timeout: 4000 });
});

test("Send now releases both split messages or only the addressed message for a mention", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  for (const name of ["Steve", "Will"]) await runningAgent(page, daemon, name);
  for (const split of [false, true]) {
    const id = split ? "early-split" : "early-mention";
    await say(daemon, "Steven ask Will about the deployment", { id });
    const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
    await unsure.getByRole("button", { name: split ? /Will/ : /Steve/ }).click();
    const card = page.getByRole("status").filter({ hasText: split ? "Two messages" : "Will is mentioned" });
    const send = card.getByRole("button", { name: split ? "Send both now" : "Send to Steve now" });
    await expect(send).toBeVisible({ timeout: 3000 });
    await captureCard(card, id);
    const released = page.waitForResponse(response => response.url() === daemon.baseURL + "/api/voice/cards/" + id + "/send-now");
    await send.click();
    expect((await released).ok()).toBe(true);
    const outcome = page.getByRole("status").filter({ hasText: "Sent to Steve" });
    if (split) await expect(outcome.filter({ hasText: "Sent to Will" })).toBeVisible();
    else {
      await expect(outcome).toBeVisible();
      await expect(outcome).not.toContainText("Will");
    }
  }
});

test("cancelling a split shows the executed stop and cancels only the remaining message", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await runningAgent(page, daemon, "Steve");
  await runningAgent(page, daemon, "Will");
  await say(daemon, "Steve, inspect the build, and Will, stop");
  const card = page.getByRole("status").filter({ hasText: "Steve" });
  await card.filter({ hasText: "Who is this for?" }).getByRole("button", { name: /Will/ }).click();
  await expect(card).toContainText("the remaining message");
  await expect(card).toContainText("stop sent", { timeout: 3000 });
  await expect(card.getByRole("button", { name: "Send to Steve now" })).toBeVisible();
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toContainText("Steve · Cancelled");
  await expect(card).toContainText("Stop sent to Will");
  await captureCard(card, "split-stop-cancelled");
});

test("a mixed split shows both delivery outcomes and recalls only the held part", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await runningAgent(page, daemon, "Steve");
  const will = await runningAgent(page, daemon, "Will");
  const title = "Which deployment should I review?";
  const ask = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) }, data: { env: {}, cwd: will.cwd, kind: "input", title, body: title },
  });
  expect(ask.ok(), await ask.text()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } })).ok()).toBe(true);
  const pendingWords = async () => {
    const sessions: Session[] = await (await page.request.get(daemon.baseURL + "/api/sessions")).json();
    return sessions.find(s => s.id === will.id)?.pendingTurns.map(turn => [turn.id, turn.spokenWords]);
  };
  await say(daemon, "Will, keep the earlier message", { id: "earlier" });
  const earlier = ["voice:earlier", "keep the earlier message"];
  await expect.poll(pendingWords).toEqual([earlier]);
  await say(daemon, "Steven ask Will about the deployment", { id: "split" });
  await page.getByRole("status").filter({ hasText: "Who is this for?" }).getByRole("button", { name: /Will/ }).click();
  const mixed = page.getByRole("status").filter({ hasText: "Sent to Steve" });
  await expect(mixed).toContainText("Held for Will");
  await expect(page.getByRole("status").filter({ hasText: "Held for Will" })).toHaveCount(2);
  await page.reload();
  await expect(mixed).toContainText(title);
  await expect.poll(pendingWords).toEqual([earlier, ["voice:split#2", "about the deployment"]]);
  await captureCard(mixed, "mixed-split-held");
  const recall = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url() === daemon.baseURL + "/api/sessions/" + encodeURIComponent(will.id) + "/pending-turns/voice%3Asplit%232/recall");
  await mixed.getByRole("button", { name: "Cancel message" }).click();
  expect(await (await recall).json()).toEqual({ ok: true, text: "about the deployment" });
  await expect(mixed).toContainText("Will · Cancelled");
  await expect(page.getByRole("status").filter({ hasText: "Held for Will" })).toHaveCount(1);
  await expect.poll(pendingWords).toEqual([earlier]);
  await captureCard(mixed, "mixed-split-recalled");
});

test("a held transcript scrolls inside a split with a failed sibling", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  await runningAgent(page, daemon, "Will");
  const question = "Which release should I check?";
  expect((await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, kind: "input", title: question, body: question },
  })).ok()).toBe(true);
  // Refuse only the second part in this fixture's outbox so the daemon publishes a mixed result.
  withDaemonDb(daemon, db => db.exec(`
    CREATE TRIGGER refuse_split_sibling BEFORE INSERT ON pending_turns
    WHEN NEW.id = 'voice:mixed-long#2' BEGIN SELECT RAISE(ABORT, 'Test outbox refused the sibling'); END
  `));
  await page.setViewportSize({ width: 560, height: 420 });
  const words = "Review the build output. ".repeat(60) + "Start at the final check";
  await say(daemon, "Steve, " + words + ", and Will, review the release", { id: "mixed-long" });
  const card = page.getByRole("status");
  await card.getByRole("button", { name: /Will/ }).click();
  const splitTranscript = card.getByRole("region", { name: "Spoken message" });
  await expect(splitTranscript).toContainText("Start at the final check");
  await readTranscriptWithKeyboard(splitTranscript, card.getByRole("button", { name: "Cancel", exact: true }), "Shift+Tab");
  await card.getByRole("button", { name: "Send both now" }).click();
  const mixed = card.filter({ hasText: "Held for Steve" });
  await expect(mixed).toContainText("Failed to send to Will");
  const recall = mixed.getByRole("button", { name: "Cancel message" });
  const transcript = mixed.getByRole("region", { name: "Spoken message" });
  await expect(transcript).toContainText("Start at the final check");
  await readTranscriptWithKeyboard(transcript, recall, "Tab");
  for (const control of [recall, mixed.getByRole("button", { name: "Open question" }), mixed.getByText("Failed to send to Will")]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await captureCard(mixed, "held-scroll-with-failed-sibling");
  const receipt = page.waitForResponse(r => r.url().endsWith("/pending-turns/voice%3Amixed-long/recall"));
  await recall.click();
  expect((await receipt).ok()).toBe(true);
  await expect(mixed).toHaveCount(0);
});

test("without randomUUID a pending card can cancel and a stopped resident can relaunch", async ({ dashboard: page, daemon }) => {
  // Plain HTTP on a LAN exposes getRandomValues but omits the secure-context UUID method.
  await page.addInitScript(() => { Reflect.deleteProperty(Crypto.prototype, "randomUUID"); });
  await page.reload();
  await setupCards(page, daemon);
  const launches: string[] = [];
  await page.route("**/api/residents/profiles/*/launch", async route => {
    launches.push(route.request().postDataJSON().requestId);
    if (launches.length === 1) await route.fulfill({ status: 503, json: { error: "Try the launch again" } });
    else await route.continue();
  });
  const resident = await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
    identity: { name: "Build reviewer", referenceName: "Marlowe", description: "Reviews builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
  } } });
  expect(resident.ok(), await resident.text()).toBe(true);
  expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe("undefined");
  await say(daemon, "Marlowe, cancel this one");
  await page.getByRole("status").filter({ hasText: 'To "Marlowe"' }).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
  await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } });
  await say(daemon, "Marlowe, check the build");
  const card = page.getByRole("status").filter({ hasText: `"Marlowe" isn't running` });
  await expect(card).toContainText("Nothing was sent");
  await captureCard(card, "resident");
  await card.getByRole("button", { name: 'Relaunch "Marlowe"' }).click();
  await expect(card).toContainText("Try the launch again");
  await card.getByRole("button", { name: 'Relaunch "Marlowe"' }).click();
  // An accepted relaunch takes the card away at once; the refused one above kept it with its reason.
  await expect(card).toHaveCount(0, { timeout: 5000 });
  await expect.poll(async () => ((await (await page.request.get(daemon.baseURL + "/api/sessions")).json()) as Session[]).some(s => s.task?.kind === "resident")).toBe(true);
  expect(launches).toHaveLength(2);
  expect(launches[0]).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
  expect(launches[1]).toBe(launches[0]);
});

test("a stopped resident stays visible through keyboard focus, reconnect and a slow relaunch", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } });
  expect((await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
    identity: { name: "Marlowe", description: "Reviews builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
  } } })).ok()).toBe(true);
  const release = Promise.withResolvers<void>();
  await page.route("**/api/residents/profiles/*/launch", async route => {
    await release.promise;
    await route.fulfill({ status: 503, json: { error: "Try the launch again" } });
  });
  await page.clock.install();
  await say(daemon, "Marlowe, check the build");
  const card = page.getByRole("status").filter({ hasText: "Marlowe isn't running" });
  const launch = card.getByRole("button", { name: "Relaunch Marlowe" });
  await launch.focus();
  await page.clock.fastForward(9000);
  await expect(launch).toBeFocused({ timeout: 3000 });
  await expect(card).toHaveCSS("opacity", "1");
  await launch.press("Enter");
  await expect(launch).toBeDisabled();
  await page.getByRole("button", { name: "Dispatch", exact: true }).focus();
  await page.clock.fastForward(9000);
  try {
    await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: true, seconds: 30 } } });
    await say(daemon, "Marlowe, restart the build");
    const pending = page.getByRole("status").filter({ hasText: "restart the build" });
    await expect(pending.getByRole("button", { name: "Cancel" })).toBeVisible();
    await daemon.crash();
    await expect(page.locator(".pulse")).toHaveClass(/is-down/);
    await daemon.restart();
    // A fresh daemon snapshot has neither the pending delivery nor the local relaunch result.
    await expect(pending).toHaveCount(0);
    await expect(launch).toBeDisabled({ timeout: 3000 });
    await expect(launch).toBeVisible();
    await expect(card).toHaveCSS("opacity", "1");
    await captureCard(card, "reconnected-relaunch-in-progress");
  } finally {
    release.resolve();
  }
  await expect(card).toContainText("Try the launch again");
  await expect(launch).toBeEnabled();
  await page.clock.fastForward(6000);
  await expect(card).toContainText("Try the launch again");
  await captureCard(card, "reconnected-relaunch-retry");
  await page.clock.fastForward(3000);
  await expect(card).toHaveCount(0);
});

test("a finished task opens a separate follow-up draft and preserves the regular dispatch", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } });
  const openDispatch = page.getByRole("button", { name: "Dispatch" });
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  const repo = dialog.getByPlaceholder("search repos or type a path…");
  const intent = dialog.getByPlaceholder("What should this agent do?");
  const regularRepo = daemon.repo + "-other";
  await openDispatch.click();
  await repo.fill(regularRepo);
  await intent.fill("Keep this unrelated dispatch");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  for (const name of ["Steve", "Will"]) {
    const session = await runningAgent(page, daemon, name);
    expect((await page.request.post(daemon.baseURL + "/api/tasks/" + session.task!.id + "/complete", { data: { outcome: "Done" } })).ok()).toBe(true);
  }
  await page.route("**/api/environment/checks", route => route.fulfill({ json: { checks: [{
    id: "mission-hook-events", label: "Claude Code hook events", warning: "Hook event missing", detail: null,
  }] } }));
  await page.evaluate(() => { window.location.hash = "#/library/personas/new"; });
  const nameField = page.getByRole("textbox", { name: "Name", exact: true });
  await nameField.fill("Unfinished reviewer");
  await nameField.blur();
  await page.clock.install();
  await say(daemon, "Steve, check again");
  const done = page.getByRole("status").filter({ hasText: "Steve has finished" });
  await captureCard(done, "finished");
  const followUp = done.getByRole("button", { name: "Start a follow-up task" });
  await followUp.focus();
  await page.clock.fastForward(9000);
  await expect(followUp).toBeFocused({ timeout: 3000 });
  await expect(done).toHaveCSS("opacity", "1");
  await followUp.press("Enter");
  const leave = page.getByRole("dialog", { name: "Leave with unsaved changes" });
  await expectContentClearsBorder(leave);
  await expect(dialog).toHaveCount(0);
  // Browser navigation back to the accepted address supersedes the held follow-up.
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await expect(leave).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await expect(nameField).toHaveValue("Unfinished reviewer");
  await followUp.click();
  // The superseded opening left the card; the one that opens the draft closes it.
  await expect(done).toBeVisible();
  await leave.getByRole("button", { name: "Discard and leave" }).click();
  await expect(done).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await expect(repo).toHaveValue(daemon.repo);
  await expect(intent).toHaveValue("");
  await intent.fill("Only for the follow-up");
  const transfer = await page.evaluateHandle(() => {
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], "first-follow-up.png", { type: "image/png" }));
    return data;
  });
  await dialog.locator(".drop-zone").dispatchEvent("drop", { dataTransfer: transfer });
  await transfer.dispose();
  const attachment = dialog.getByRole("button", { name: "Remove first-follow-up.png" });
  await expect(attachment).toBeVisible();
  await dialog.getByRole("button", { name: "Fix Claude Code hook events in Setup" }).click();
  await expect(page).toHaveURL(/#\/settings\/setup/);
  await expect(dialog).toHaveCount(0);
  await openDispatch.click();
  await expectContentClearsBorder(dialog);
  await expect(repo).toHaveValue(daemon.repo);
  await expect(intent).toHaveValue("Only for the follow-up");
  await expect(attachment).toBeVisible();
  await attachment.focus();
  await say(daemon, "Will, check again");
  await page.getByRole("status").filter({ hasText: "Will has finished" }).getByRole("button", { name: "Start a follow-up task" }).click();
  await expect(intent).toHaveValue("", { timeout: 3000 });
  await expectContentClearsBorder(dialog);
  await expect(repo).toHaveValue(daemon.repo);
  await expect(attachment).toHaveCount(0);
  await intent.fill("Discard this edit");
  await dialog.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(intent).toHaveValue("");
  await expect(repo).toHaveValue(daemon.repo);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await openDispatch.click();
  await expect(repo).toHaveValue(regularRepo);
  await expect(intent).toHaveValue("Keep this unrelated dispatch");
});
for (const exitTiming of ["before", "after"] as const) {
  test(`a voice follow-up keeps its repository when the tour exits ${exitTiming} lookup finishes`, async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon);
    await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } });
    const steve = await runningAgent(page, daemon, "Steve");
    expect((await page.request.post(daemon.baseURL + "/api/tasks/" + steve.task!.id + "/complete", { data: { outcome: "Done" } })).ok()).toBe(true);
    // From the sidebar's Help & tours links, so Guided tours in Setup (on by default) is switched off.
    await pinSidebarTourLinks(daemon);
    await page.goto(daemon.baseURL + "/#/settings/display");
    const startTour = page.getByRole("button", { name: "Start See the work tour" });
    await expect(startTour).toBeVisible();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/voice/tasks/*/follow-up", async route => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    await say(daemon, "Steve, review the next change");
    const lookup = page.waitForRequest(request => request.url().endsWith("/follow-up"));
    await page.getByRole("button", { name: "Start a follow-up task" }).click();
    await lookup;
    try {
      await startTour.click();
      await expect(page.getByText("Step 1 of 14")).toBeVisible();
      if (exitTiming === "before") {
        await page.getByRole("button", { name: "Exit tour" }).click();
        await expect(page.getByText("Step 1 of 14")).toHaveCount(0);
      }
    } finally {
      release.resolve();
    }
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue(daemon.repo, { timeout: 5000 });
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeVisible();
    await expectContentClearsBorder(dialog);
    if (exitTiming === "after") await page.getByRole("button", { name: "Exit tour" }).click();
    const intent = dialog.getByPlaceholder("What should this agent do?");
    await intent.fill("Review the next change", { timeout: 5000 });
    await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue(daemon.repo);
    await page.mouse.move(0, 0);
    if (exitTiming === "after") await captureCard(dialog.locator(".modal-foot"), "tour-follow-up-actions");
    else await captureCard(intent, "follow-up-after-tour-exit");
  });
}

for (const opening of ["follow-up", "regular Dispatch"]) {
  test(`a delayed follow-up lookup cannot replace a newer ${opening} opening`, async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon);
    await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } });
    const secondRepo = seedRepo(daemon.workspace, "second-opening");
    for (const name of opening === "follow-up" ? ["Steve", "Will"] : ["Steve"]) {
      const session = await runningAgent(page, daemon, name, name === "Will" ? secondRepo : daemon.repo);
      expect((await page.request.post(daemon.baseURL + "/api/tasks/" + session.task!.id + "/complete", { data: { outcome: "Done" } })).ok()).toBe(true);
    }
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/voice/tasks/*/follow-up", async route => {
      const response = await route.fetch();
      waiting.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    const older = page.getByRole("status").filter({ hasText: "Steve has finished" });
    await say(daemon, "Steve, check again");
    await older.getByRole("button", { name: "Start a follow-up task" }).click();
    await waiting.promise;
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    const intent = dialog.getByPlaceholder("What should this agent do?");
    try {
      if (opening === "follow-up") {
        await say(daemon, "Will, check again");
        await page.getByRole("status").filter({ hasText: "Will has finished" }).getByRole("button", { name: "Start a follow-up task" }).click();
      } else {
        await page.getByRole("button", { name: "Dispatch", exact: true }).click();
      }
      await expectContentClearsBorder(dialog);
      const repo = dialog.getByPlaceholder("search repos or type a path…");
      if (opening === "regular Dispatch") await repo.fill(secondRepo);
      await expect(repo).toHaveValue(secondRepo);
      await intent.fill("Keep the second opening");
      await expect(older.getByRole("button", { name: "Start a follow-up task" })).toBeDisabled();
    } finally {
      release.resolve();
    }
    // The old action has finished and its caller can act again.
    await expect(older.getByRole("button", { name: "Start a follow-up task" })).toBeEnabled();
    await expect(intent).toHaveValue("Keep the second opening");
    await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue(secondRepo);
  });
}

test("a queued card becomes held and stays recallable past its original expiry when a blocking question opens", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const sessionURL = daemon.baseURL + "/api/sessions/" + encodeURIComponent(steve.id);
  expect((await page.request.post(sessionURL + "/send", {
    data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" },
  })).ok()).toBe(true);
  await page.clock.install();
  const words = "check the queued build";
  await say(daemon, "Steve, " + words, { id: "queued-then-held" });
  await page.getByRole("button", { name: "Send now" }).click();
  const queued = page.getByRole("status").filter({ hasText: "Queued behind Steve" });
  await expect(queued).toBeVisible();
  await captureCard(queued, "queued-before-question");

  const title = "Which build should I check?";
  const ask = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, kind: "input", title, body: title, asyncCapable: true, convertible: true },
  });
  expect(ask.ok(), await ask.text()).toBe(true);
  await page.clock.fastForward(9000);
  const held = page.getByRole("status").filter({ hasText: "Held for Steve" });
  await expect(held).toContainText(title);
  await expect(held).toContainText("Your message stays queued until there are no blocking questions.");
  await expect(held).not.toContainText("older session");
  await expect(queued).toHaveCount(0);
  await expect(held.getByRole("button", { name: "Open question" })).toBeEnabled();
  const recall = held.getByRole("button", { name: "Cancel message" });
  await expect(recall).toBeEnabled();
  await expectCardGeometry(held, "routing-exceptions", ".rx-card.is-held");
  await page.mouse.move(0, 0);
  await captureCard(held, "held-blocking-question");
  await page.reload();
  const receipt = page.waitForResponse(response => response.url() === sessionURL + "/pending-turns/" + encodeURIComponent("voice:queued-then-held") + "/recall");
  await recall.click();
  expect(await (await receipt).json()).toEqual({ ok: true, text: words });
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
});

test("a dashboard countdown stays in view when newer held outcomes fill the stack", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await runningAgent(page, daemon, "Steve");
  const will = await runningAgent(page, daemon, "Will");
  const question = "Which release should I check?";
  expect((await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: will.cwd, kind: "input", title: question, body: question },
  })).ok()).toBe(true);
  await page.setViewportSize({ width: 560, height: 420 });
  await say(daemon, "Steve, check the build", { id: "active-build" });
  const pending = page.getByRole("status").filter({ hasText: "To Steve" });
  const cancel = pending.getByRole("button", { name: "Cancel", exact: true });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } })).ok()).toBe(true);
  for (const topic of ["tests", "docs", "release"]) await say(daemon, "Will, review the " + topic);
  const held = page.getByRole("status").filter({ hasText: "Held for Will" });
  await expect(held).toHaveCount(3);
  for (const control of [pending.getByText("To Steve", { exact: true }), pending.locator(".vc-seconds"), cancel,
    pending.getByRole("button", { name: "Send now" })]) await expect(control).toBeInViewport({ ratio: 1, timeout: 3000 });
  await captureCard(page.locator(".voice-card-stack"), "active-countdown-before-held-outcomes");
  const response = page.waitForResponse(r => r.url().endsWith("/cards/active-build/cancel"));
  await cancel.click();
  expect((await response).ok()).toBe(true);
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
  await expect(held).toHaveCount(3);
});

test("two dashboard cards held by the same question identify and recall their own spoken words", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const question = "Which build should I check?";
  const ask = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, kind: "input", title: question, body: question },
  });
  expect(ask.ok()).toBe(true);
  const held = page.getByRole("status").filter({ hasText: "Held for Steve" });
  const turns = [
    { id: "first-held", words: "check the staging build" },
    { id: "second-held", words: "check the production build" },
  ];
  for (const { id, words } of turns) {
    await say(daemon, "Steve, " + words, { id });
    await page.getByRole("button", { name: "Send now" }).click();
  }
  await expect(held.filter({ hasText: question })).toHaveCount(2);
  const byWords = (words: string) => held.filter({ has: page.getByText(words, { exact: true }) });
  for (const { words } of turns) {
    await expect(byWords(words).getByText(words, { exact: true })).toBeVisible();
    await expect(byWords(words).getByRole("button", { name: "Cancel message" })).toHaveAccessibleDescription(new RegExp(words));
  }
  await page.mouse.move(0, 0);
  await captureCard(page.locator(".voice-card-stack"), "distinct-held-messages");
  for (const { id, words } of turns) {
    const response = page.waitForResponse(r => r.url().endsWith("/pending-turns/" + encodeURIComponent("voice:" + id) + "/recall"));
    await byWords(words).getByRole("button", { name: "Cancel message" }).click();
    expect(await (await response).json()).toEqual({ ok: true, text: words });
    await expect(byWords(words)).toHaveCount(0);
  }
  await expect(held).toHaveCount(0);
});

test("a held card identifies the blocking question and recalls the queued words", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const session = await runningAgent(page, daemon, "Steve");
  const title = "SQLite or Postgres for the cache?";
  const ask = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) }, data: { env: {}, cwd: session.cwd, kind: "input", title, body: title },
  });
  expect(ask.ok(), await ask.text()).toBe(true);
  await say(daemon, "Steve, use Postgres");
  await page.getByRole("button", { name: "Send now" }).click();
  const held = page.getByRole("status").filter({ hasText: "Held for Steve" });
  await expect(held).toContainText(title);
  await page.reload();
  await expect(held).toContainText(title);
  await captureCard(held, "held");
  await page.evaluate(() => { window.location.hash = "#/library/personas/new"; });
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Unfinished persona");
  const recall = held.getByRole("button", { name: "Cancel message" });
  await page.route("**/pending-turns/*/recall", () => {}, { times: 1 });
  await recall.click();
  await expect(held).toContainText("Recall was not confirmed", { timeout: 6000 });
  await expect(recall).toBeEnabled();
  await held.getByRole("button", { name: "Open question" }).click();
  const leave = page.getByRole("dialog", { name: "Leave with unsaved changes" });
  await expectContentClearsBorder(leave);
  const question = page.getByRole("dialog").filter({ hasText: title });
  await expect(question).toHaveCount(0);
  await leave.getByRole("button", { name: "Discard and leave" }).click();
  await expectContentClearsBorder(question);
  await page.keyboard.press("Escape");
  await recall.click();
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
  await expect.poll(async () => ((await (await page.request.get(daemon.baseURL + "/api/sessions")).json()) as Session[]).find(s => s.id === session.id)?.pendingTurns.length).toBe(0);
});

test("Open question opens and answers the exact blocker named by the Held card", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const headers = { "x-harness-token": voiceToken(daemon) };
  const filedTitle = "Which branch should we document later?";
  const blockingTitle = "Which build is blocked?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers, data: {
    env: {}, cwd: steve.cwd, kind: "input", title: filedTitle, body: filedTitle, asyncCapable: true, snoozable: true,
  } });
  expect((await filed.json()).wait).toBe("message");
  const created = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers, data: {
    env: {}, cwd: steve.cwd, kind: "input", title: blockingTitle, body: blockingTitle,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  await say(daemon, "Steve, inspect the next release");
  await page.getByRole("button", { name: "Send now" }).click();
  const held = page.getByRole("status").filter({ hasText: "Held for Steve" });
  await expect(held).toContainText(blockingTitle);
  await held.getByRole("button", { name: "Open question" }).click();
  const dialog = page.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText(blockingTitle);
  await expect(dialog).not.toContainText(filedTitle, { timeout: 2000 });
  await dialog.getByPlaceholder("Your answer…").fill("The release build");
  await captureCard(dialog, "held-open-exact-blocker");
  await dialog.getByRole("button", { name: "Send answer" }).click();
  await expect(dialog).toHaveCount(0);
  const reviews = await (await page.request.get(daemon.baseURL + "/api/reviews")).json() as { title: string; status: string }[];
  expect(reviews).toContainEqual(expect.objectContaining({ title: filedTitle, status: "pending" }));
  await expect(held).toHaveCount(0);
});

for (const transition of ["restart", "Voice re-enable"] as const) {
  test(`a held turn restores its question and recall after its call sign is removed on ${transition}`, async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon);
    const steve = await runningAgent(page, daemon, "Steve");
    const question = "Which release needs review?";
    expect((await page.request.post(daemon.baseURL + "/mcp/reviews", {
      headers: { "x-harness-token": voiceToken(daemon) },
      data: { env: {}, cwd: steve.cwd, kind: "input", title: question, body: question },
    })).ok()).toBe(true);
    await say(daemon, "Steve, inspect the held release", { id: "removed-call-sign" });
    await page.getByRole("button", { name: "Send now" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Held for Steve" })).toContainText(question);
    const changed = await page.request.post(daemon.baseURL + "/api/tasks/" + steve.task!.id + "/update", { data: { callSign: null } });
    expect(changed.ok(), await changed.text()).toBe(true);
    if (transition === "restart") {
      await daemon.crash();
      await daemon.restart();
      await page.reload();
    } else {
      for (const enabled of [false, true]) {
        const response = await page.request.put(daemon.baseURL + "/api/feature-flags", {
          data: { kind: "flag", id: "voice", enabled },
        });
        expect(response.ok(), await response.text()).toBe(true);
        if (!enabled) await expect(page.getByRole("status").filter({ hasText: "inspect the held release" })).toHaveCount(0);
      }
    }
    const restored = page.getByRole("status").filter({ hasText: "inspect the held release" });
    await expect(restored).toContainText("Held for Steve on builds", { timeout: 6000 });
    await expect(restored).toContainText(question);
    await expect(restored.getByRole("button", { name: "Open question" })).toBeEnabled();
    await expect(restored.getByText(/Say .*answer/)).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expectCardGeometry(restored, "routing-exceptions", ".rx-card.is-held");
    await captureCard(restored, transition === "restart" ? "held-without-call-sign" : "held-after-voice-reenabled");
    const recall = page.waitForResponse(r => r.url().endsWith("/pending-turns/voice%3Aremoved-call-sign/recall"));
    await restored.getByRole("button", { name: "Cancel message" }).click();
    expect(await (await recall).json()).toEqual({ ok: true, text: "inspect the held release" });
    await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
  });
}

test("a nonblocking question after daemon restart leaves the spoken turn queued without a held card", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const sessionURL = daemon.baseURL + "/api/sessions/" + encodeURIComponent(steve.id);
  const ask = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, asyncCapable: true, kind: "input", title: "Which release?", body: "Keep working meanwhile.", snoozable: true },
  });
  expect((await ask.json()).wait).toBe("message");
  // Pausing keeps the row queued across restart independently of the filed question.
  expect((await page.request.post(sessionURL + "/pause", { data: { mode: "now" } })).ok()).toBe(true);
  await say(daemon, "Steve, check the release", { id: "still-queued" });
  await page.getByRole("button", { name: "Send now" }).click();
  const queued = page.getByRole("status").filter({ hasText: "Queued for Steve" });
  await expect(queued).toBeVisible();
  await expect(queued).not.toContainText("current turn");
  await captureCard(queued, "paused-queued-receipt");
  await daemon.crash();
  await daemon.restart();
  await page.reload();
  await expect.poll(async () => {
    const sessions = await (await page.request.get(daemon.baseURL + "/api/sessions")).json() as Session[];
    const session = sessions.find(s => s.id === steve.id);
    return [session?.pendingReviews, session?.openQuestions, session?.pendingTurns.map(turn => turn.spokenWords)];
  }).toEqual([0, 1, ["check the release"]]);
  await expect(page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: steve.task!.callSign! }).first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Held for Steve" })).toHaveCount(0);
});
