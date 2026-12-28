import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { voiceToken } from "../fixtures/voice.ts";
import { armedClicks, pretendToBeTheDesktopApp, storedDecisionVerified } from "../fixtures/desktop-decision-bridge.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { ReviewItem, Session } from "../../src/shared/types.ts";

/*
 * The fixture daemon is a standalone process: the desktop app did not start it, so it has no private
 * channel to the shell, exactly as the background service has none. The dashboard sits in a plain
 * browser, so the desktop bridge is a stub (`desktop-decision-bridge.ts`) that records every click it
 * is asked to arm. Nothing here replaces the daemon's own answers. A real shell with a daemon that has
 * the channel is `workflow-operator-decision.spec.ts`.
 */
async function askWorkflowQuestion(
  daemon: DaemonHandle, session: Session, title: string, fields: Record<string, unknown> = {},
): Promise<string> {
  const result = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({
      kind: "input", env: {}, cwd: session.cwd, sessionId: session.id, title, body: title, workflowDecisionEligible: true,
      ...fields,
    }),
  });
  expect(result.ok, await result.clone().text()).toBe(true);
  return (await result.json()).id as string;
}

/** Hold the daemon's health answer until the returned release is called, as a busy daemon would. */
async function holdHealth(page: Page): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/health", async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

/** Count the requests this page makes whose URL ends with `suffix`, from now on. */
function countRequests(page: Page, suffix: string): () => number {
  let count = 0;
  page.on("request", (request) => { if (request.url().endsWith(suffix)) count += 1; });
  return () => count;
}

/** A promise the test settles, to order the daemon's answers as it needs. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Two animation frames: React has applied whatever a response that has just arrived set. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((done) => {
  requestAnimationFrame(() => requestAnimationFrame(() => done()));
}));

const focusWindow = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

async function review(daemon: DaemonHandle, id: string): Promise<ReviewItem> {
  return await (await fetch(`${daemon.baseURL}/api/reviews/${id}`)).json() as ReviewItem;
}

async function openInbox(page: Page) {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to answer" }).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  return inbox;
}

async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  await page.mouse.move(0, 0);
  const dir = artifactsDir("workflow-decision-service-mode");
  mkdirSync(dir, { recursive: true });
  await page.getByRole("dialog", { name: "Attention inbox" }).screenshot({ path: join(dir, `${name}.png`) });
}

test("a daemon the app did not start says so before Submit and the answer goes to the session in one step", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow this change?");
  const inbox = await openInbox(page);

  // Said up front, before anything is typed or sent, and in the words of what the send does.
  const note = inbox.getByRole("note");
  await expect(note).toContainText("goes to the agent but is not recorded as a workflow decision");
  await expect(note).toContainText("not started by the desktop app");
  await expect(inbox.getByRole("alert")).toHaveCount(0);

  const answerField = inbox.getByPlaceholder("Your answer…");
  await answerField.fill("Yes, allow it.");
  await capture(page, "note-before-send");
  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  const resolveResponse = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await inbox.getByRole("button", { name: "Send answer", exact: true }).click();

  // One attempt, no failed round trip: the daemon was never asked to confirm a click.
  const sent = (await resolveRequest).postDataJSON();
  expect(sent).not.toHaveProperty("workflowDecisionRequestId");
  expect(sent.response).toBe("Yes, allow it.");
  expect((await resolveResponse).status()).toBe(200);
  expect(await armedClicks(page)).toBe(0);
  await expect(answerField).toBeHidden();
  await expect(inbox.getByRole("button", { name: "Send answer to session only" })).toHaveCount(0);
  const answered = await review(daemon, id);
  expect(answered).toMatchObject({ status: "answered", response: "Yes, allow it." });
  // Delivered to the session, and stored as an ordinary answer: nothing verified it.
  expect(storedDecisionVerified(daemon, id)).toBe(false);
});

test("a daemon that does not say keeps trying, and its refusal names the cause and reads as an error", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  // An older daemon reports nothing, and one the page cannot reach yet reports nothing either.
  // Only an explicit false changes what Submit does, so this is the path that always existed.
  await page.route("**/api/health", async (route) => {
    const body = await (await route.fetch()).json() as Record<string, unknown>;
    delete body.workflowDecisionChannel;
    await route.fulfill({ json: body });
  });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow this other change?");
  const inbox = await openInbox(page);
  await expect(inbox.getByPlaceholder("Your answer…")).toBeVisible();
  await expect(inbox.getByText("goes to the agent but is not recorded")).toHaveCount(0);

  const answerField = inbox.getByPlaceholder("Your answer…");
  await answerField.fill("Go ahead.");
  const refused = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await inbox.getByRole("button", { name: "Send answer", exact: true }).click();
  const refusal = await refused;
  expect(refusal.status()).toBe(409);
  expect((await refusal.json()).code).toBe("workflow_decision_channel_unavailable");
  expect(await armedClicks(page)).toBe(1);

  // The refusal names why and what the offer does not do, in the colour of an error, with the
  // offer set clear of the message.
  const alert = inbox.getByRole("alert");
  await expect(alert).toContainText("the desktop app did not start it");
  await expect(alert).toContainText("will not be recorded as a workflow decision");
  await expect(answerField).toHaveValue("Go ahead.");
  const offer = inbox.getByRole("button", { name: "Send answer to session only" });
  await expect(offer).toBeVisible();
  const [messageBox, offerBox] = [await alert.boundingBox(), await offer.boundingBox()];
  expect(offerBox!.y - (messageBox!.y + messageBox!.height)).toBeGreaterThanOrEqual(6);
  const colors = await alert.evaluate((element) => {
    const read = (value: string) => { const probe = document.createElement("i"); probe.style.color = value; document.body.append(probe); const resolved = getComputedStyle(probe).color; probe.remove(); return resolved; };
    return { message: getComputedStyle(element).color, danger: read("var(--danger)") };
  });
  expect(colors.message).toBe(colors.danger);
  await capture(page, "refusal-after-failed-attempt");

  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  await offer.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  await expect(answerField).toBeHidden();
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "Go ahead." });
});

test("the send waits for the daemon's answer, so no click is armed before it is known", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  const release = await holdHealth(page);
  const resolves: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/resolve")) resolves.push(request.url()); });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow this held change?");
  const inbox = await openInbox(page);

  // Held for the wait only: the field stays editable, and nothing can be sent or armed.
  const answerField = inbox.getByPlaceholder("Your answer…");
  await expect(answerField).toBeEnabled();
  await answerField.fill("Typed while the daemon had not answered.");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  await expect(send).toBeDisabled();
  await expect(inbox.getByText("goes to the agent but is not recorded")).toHaveCount(0);
  expect(resolves).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);

  release();
  await expect(send).toBeEnabled();
  await expect(inbox.getByRole("note")).toContainText("not recorded as a workflow decision");
  await expect(answerField).toHaveValue("Typed while the daemon had not answered.");
  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect(await armedClicks(page)).toBe(0);
  await expect(answerField).toBeHidden();
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "Typed while the daemon had not answered." });
});

test("a question with options holds Submit the same way and then sends in one step", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  const release = await holdHealth(page);
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the preview?", { decisions: [
    { id: "q", question: "Allow the preview?", options: [{ id: "yes", label: "Allow" }, { id: "no", label: "Deny" }] },
  ] });
  const inbox = await openInbox(page);

  await inbox.getByRole("radio", { name: /Allow/ }).check();
  const submit = inbox.getByRole("button", { name: "Submit", exact: true });
  await expect(submit).toBeDisabled();
  expect(await armedClicks(page)).toBe(0);

  release();
  await expect(submit).toBeEnabled();
  await expect(inbox.getByRole("note")).toContainText("not recorded as a workflow decision");
  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  await submit.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect(await armedClicks(page)).toBe(0);
  await expect.poll(async () => (await review(daemon, id)).status).toBe("answered");
  expect(storedDecisionVerified(daemon, id)).toBe(false);
});

test("a later read holds the send again, on focus and on a new card, and the note does not blink", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  const session = await runningAgent(page, daemon, "Steve");
  const first = await askWorkflowQuestion(daemon, session, "Allow the first change?");
  const inbox = await openInbox(page);
  const note = inbox.getByRole("note");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  const answerField = inbox.getByPlaceholder("Your answer…");
  await answerField.fill("A draft that must survive.");
  await expect(note).toContainText("not recorded as a workflow decision");
  await expect(send).toBeEnabled();
  const resolves: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/resolve")) resolves.push(request.url()); });

  // The window regains focus after the answer was read: an answer already in hand is not trusted
  // at click time, so the send is held until a read begun by the focus settles. The note stays.
  const releaseFocusRead = await holdHealth(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(send).toBeDisabled();
  await expect(note).toBeVisible();
  await expect(answerField).toHaveValue("A draft that must survive.");
  expect(resolves).toHaveLength(0);
  expect(await armedClicks(page)).toBe(0);
  releaseFocusRead();
  await expect(send).toBeEnabled();

  // A card that mounts after the answer was read starts held as well, rather than from that answer.
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();
  const releaseMountRead = await holdHealth(page);
  const reopened = await openInbox(page);
  const reopenedSend = reopened.getByRole("button", { name: "Send answer", exact: true });
  await expect(reopenedSend).toBeDisabled();
  expect(await armedClicks(page)).toBe(0);
  releaseMountRead();
  await expect(reopenedSend).toBeEnabled();
  await expect(reopened.getByPlaceholder("Your answer…")).toHaveValue("A draft that must survive.");
  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${first}/resolve`));
  await reopenedSend.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect(await armedClicks(page)).toBe(0);
  await expect.poll(async () => (await review(daemon, first)).status).toBe("answered");
});

test("a re-read that says nothing after the daemon changed does not reuse the earlier answer", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the swapped change?");
  const inbox = await openInbox(page);
  const note = inbox.getByRole("note");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  const answerField = inbox.getByPlaceholder("Your answer…");

  // The service daemon said it cannot confirm a click, so the note is up.
  await expect(note).toContainText("not recorded as a workflow decision");
  await answerField.fill("Go ahead after the swap.");
  await expect(send).toBeEnabled();

  // The app then attaches to another daemon, and the next read says nothing at all. The earlier
  // `false` must not decide how this answer is sent: it is the documented unknown-capability path.
  await page.route("**/api/health", async (route) => {
    const body = await (await route.fetch()).json() as Record<string, unknown>;
    delete body.workflowDecisionChannel;
    await route.fulfill({ json: body });
  });
  await focusWindow(page);
  await expect(note).toBeHidden();
  await expect(send).toBeEnabled();
  await expect(answerField).toHaveValue("Go ahead after the swap.");

  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  const refused = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  const sent = (await resolveRequest).postDataJSON();
  expect(sent.workflowDecisionRequestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(await armedClicks(page)).toBe(1);
  // This standalone daemon cannot confirm, so it refuses, and the fallback is offered.
  expect((await refused).status()).toBe(409);
  await expect(inbox.getByRole("button", { name: "Send answer to session only" })).toBeVisible();
});

for (const order of ["the older read answers first", "the newer read answers first"] as const) {
  test(`overlapping reads: only the newest decides and releases the send when ${order}`, async ({ dashboard: page, daemon }) => {
    await pretendToBeTheDesktopApp(page);
    // Read 0 starts when the card mounts and would say "linked"; read 1 starts at a focus and says
    // "not linked". Each is held until the test lets it go, so they can finish in either order.
    const gates = [deferred(), deferred()];
    let requests = 0;
    await page.route("**/api/health", async (route) => {
      const index = requests++;
      if (index > 1) return route.continue();
      const body = await (await route.fetch()).json() as Record<string, unknown>;
      await gates[index]!.promise;
      await route.fulfill({ json: { ...body, workflowDecisionChannel: index === 0 } });
    });
    const session = await runningAgent(page, daemon, "Steve");
    const id = await askWorkflowQuestion(daemon, session, "Allow the overlapping change?");
    const inbox = await openInbox(page);
    const answerField = inbox.getByPlaceholder("Your answer…");
    const send = inbox.getByRole("button", { name: "Send answer", exact: true });
    const note = inbox.getByRole("note");
    await answerField.fill("Overlap answer.");
    await expect.poll(() => requests).toBe(1);
    await focusWindow(page);
    await expect.poll(() => requests).toBe(2);
    await expect(send).toBeDisabled();

    const [older, newer] = order === "the older read answers first" ? [gates[0]!, gates[1]!] : [gates[1]!, gates[0]!];
    const firstDone = page.waitForResponse((response) => response.url().endsWith("/api/health"));
    older.resolve();
    await firstDone;
    await settle(page);
    if (order === "the older read answers first") {
      // The older read finished, but the newest has not: the hold stays.
      await expect(send).toBeDisabled();
      await expect(note).toHaveCount(0);
    } else {
      // The newest read finished first and decides. Nothing is armed for it.
      await expect(send).toBeEnabled();
      await expect(note).toContainText("not recorded as a workflow decision");
    }
    // Wait for the second response itself and for the page to apply it, so the checks below cannot
    // pass in the gap before a stale answer has had its chance to replace the newest one.
    const secondDone = page.waitForResponse((response) => response.url().endsWith("/api/health"));
    newer.resolve();
    await secondDone;
    await settle(page);
    await expect(send).toBeEnabled();
    // The newest read said "not linked" whichever order they finished in, and the older "linked"
    // answer arriving late did not replace it.
    await expect(note).toContainText("not recorded as a workflow decision");

    const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
    await send.click();
    expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
    expect(await armedClicks(page)).toBe(0);
    await expect.poll(async () => (await review(daemon, id)).status).toBe("answered");
  });
}

test("an explicit linked answer arms the desktop click and sends its request id, with no session-only note", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  // The fixture daemon is standalone, so the answer is supplied: this is what a daemon the app
  // started reports. The daemon's own refusal below is the safety net, not the behavior under test.
  await page.route("**/api/health", async (route) => {
    const body = await (await route.fetch()).json() as Record<string, unknown>;
    await route.fulfill({ json: { ...body, workflowDecisionChannel: true } });
  });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the linked change?");
  const inbox = await openInbox(page);
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  const answerField = inbox.getByPlaceholder("Your answer…");
  await expect(send).toBeDisabled();
  await answerField.fill("Linked answer.");
  await expect(send).toBeEnabled();
  await expect(inbox.getByText("goes to the agent but is not recorded")).toHaveCount(0);

  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  const sent = (await resolveRequest).postDataJSON();
  expect(sent.workflowDecisionRequestId).toMatch(/^[0-9a-f-]{36}$/);
  const armed = await page.evaluate(() => (window as unknown as { __armedDecisions: unknown[] }).__armedDecisions);
  expect(armed).toEqual([{ requestId: sent.workflowDecisionRequestId, reviewId: id, decision: "Linked answer." }]);
});

test("a health read that never answers times out, releases the hold, and Submit follows the unknown-capability path", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  // A daemon too busy to answer: the request is accepted and then nothing comes back. The page's own
  // three-second limit is what ends the wait, not anything the test releases.
  const neverAnswered = deferred();
  // When the page's read began, so the limit is measured from there and not from later assertions.
  let readStartedAt = 0;
  await page.route("**/api/health", async (route) => {
    readStartedAt ||= Date.now();
    await neverAnswered.promise;
    await route.abort().catch(() => undefined);
  });
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the unanswered change?");
  const inbox = await openInbox(page);
  const answerField = inbox.getByPlaceholder("Your answer…");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  await answerField.fill("Typed while the daemon stayed silent.");

  // Held while the read is outstanding, then released by the timeout, not by an answer.
  await expect(send).toBeDisabled();
  expect(await armedClicks(page)).toBe(0);
  await expect(send).toBeEnabled({ timeout: 10_000 });
  // The page's own three-second limit released it, not an answer: measured from the read's start,
  // with slack for the route handler running just after the request began.
  expect(readStartedAt).toBeGreaterThan(0);
  expect(Date.now() - readStartedAt).toBeGreaterThanOrEqual(2_500);
  await expect(inbox.getByText("goes to the agent but is not recorded")).toHaveCount(0);
  await expect(answerField).toHaveValue("Typed while the daemon stayed silent.");

  // No answer is the unknown-capability path: Submit asks the desktop to confirm the click, this
  // standalone daemon refuses, and the draft is kept with the session-only offer.
  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  const refused = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  expect((await resolveRequest).postDataJSON().workflowDecisionRequestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(await armedClicks(page)).toBe(1);
  expect((await refused).status()).toBe(409);
  await expect(answerField).toHaveValue("Typed while the daemon stayed silent.");
  const offer = inbox.getByRole("button", { name: "Send answer to session only" });
  await expect(offer).toBeVisible();
  await offer.click();
  await expect(answerField).toBeHidden();
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "Typed while the daemon stayed silent." });
  neverAnswered.resolve();
});

// The health check and the send hold belong to one case only: an eligible question answered from
// the desktop app. Anything else must send exactly as it always has, and must not even ask.
test("a question that is not workflow-eligible is not checked, held, or noted in the desktop app", async ({ dashboard: page, daemon }) => {
  await pretendToBeTheDesktopApp(page);
  // The daemon's health answer is held for the whole test: any answer that waited for it would hang.
  const releaseHealth = await holdHealth(page);
  const healthRequests = countRequests(page, "/api/health");
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the ordinary change?", { workflowDecisionEligible: false });
  const inbox = await openInbox(page);
  const answerField = inbox.getByPlaceholder("Your answer…");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  await answerField.fill("An ordinary answer.");
  // Well inside the three-second limit that would release a held send, so this is not a timeout.
  await expect(send).toBeEnabled({ timeout: 1_000 });
  await expect(inbox.getByText("not recorded as a workflow decision")).toHaveCount(0);

  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  const resolveResponse = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect((await resolveResponse).status()).toBe(200);
  await expect(answerField).toBeHidden();
  expect(await armedClicks(page)).toBe(0);
  expect(healthRequests()).toBe(0);
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "An ordinary answer." });
  releaseHealth();
});

test("an eligible question answered in a plain browser is not checked, held, or noted", async ({ dashboard: page, daemon }) => {
  // No desktop bridge: nothing can confirm a click, so nothing is asked and nothing is held.
  const releaseHealth = await holdHealth(page);
  const healthRequests = countRequests(page, "/api/health");
  const session = await runningAgent(page, daemon, "Steve");
  const id = await askWorkflowQuestion(daemon, session, "Allow the browser change?");
  const inbox = await openInbox(page);
  const answerField = inbox.getByPlaceholder("Your answer…");
  const send = inbox.getByRole("button", { name: "Send answer", exact: true });
  await answerField.fill("A browser answer.");
  await expect(send).toBeEnabled({ timeout: 1_000 });
  await expect(inbox.getByText("not recorded as a workflow decision")).toHaveCount(0);

  const resolveRequest = page.waitForRequest((request) => request.url().endsWith(`/reviews/${id}/resolve`));
  const resolveResponse = page.waitForResponse((response) => response.url().endsWith(`/reviews/${id}/resolve`));
  await send.click();
  expect((await resolveRequest).postDataJSON()).not.toHaveProperty("workflowDecisionRequestId");
  expect((await resolveResponse).status()).toBe(200);
  await expect(answerField).toBeHidden();
  expect(healthRequests()).toBe(0);
  expect(await review(daemon, id)).toMatchObject({ status: "answered", response: "A browser answer." });
  releaseHealth();
});
