import { createHash } from "node:crypto";
import { readFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Page } from "@playwright/test";

import { copilotRegion, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import { expect, test } from "../fixtures/test.ts";

// Issue #2628: a screenshot pasted into Copilot used to reach the agent as a file PATH in the
// prompt, which Copilot cannot open because it runs without the Read tool. The fake Claude
// records what the driver was actually handed (`sdk-user-turns.jsonl`), so these specs assert on
// the content blocks of the turn rather than on a reply. No model tokens are spent.

const capture = evidence("copilot-pasted-image");

/** A real 1x1 PNG: 70 bytes once decoded. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** The pasted pixels, as the digest the fake driver records for each image block it receives. */
const PNG_SHA256 = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
const SHOT = "Screenshot 2026-12-21 at 11.26.00 PM.png";

interface DriverTurn {
  text: string;
  blockTypes: string[];
  imageSha256: string[];
  imageMediaTypes: string[];
}

function driverTurns(recordDir: string): DriverTurn[] {
  const path = join(recordDir, "sdk-user-turns.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as DriverTurn);
}

/** Paste several screenshots at once, as a multi-file clipboard or a drop delivers them. */
async function pasteScreenshots(page: Page, placeholder: string, count: number): Promise<void> {
  const box = copilotRegion(page).getByPlaceholder(placeholder);
  await box.focus();
  await box.evaluate((element, [encoded, total]) => {
    const bytes = Uint8Array.from(atob(encoded as string), (char) => char.charCodeAt(0));
    const clipboardData = new DataTransfer();
    for (let index = 0; index < (total as number); index += 1) {
      clipboardData.items.add(new File([bytes], `shot-${index + 1}.png`, { type: "image/png" }));
    }
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, [PNG, count] as const);
}

/** Paste a screenshot the way the clipboard delivers one: a file on the paste event. */
async function pasteScreenshot(page: Page, placeholder: string): Promise<void> {
  const box = copilotRegion(page).getByPlaceholder(placeholder);
  await box.focus();
  await box.evaluate((element, [encoded, name]) => {
    const bytes = Uint8Array.from(atob(encoded!), (char) => char.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], name!, { type: "image/png" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, [PNG, SHOT] as const);
}

/** Open Copilot's console and get to the conversation's own reply box. */
async function openConversation(page: Page, daemon: Parameters<typeof startCopilot>[0]): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const first = copilotRegion(page).getByRole("textbox", { name: "Message Copilot" });
  await first.fill("Hello Copilot");
  await first.press("Enter");
  await expect(copilotRegion(page).getByText("Mock reply to: Hello Copilot")).toBeVisible({ timeout: 30_000 });
  await expect(copilotRegion(page).getByPlaceholder("Ask Copilot…")).toBeVisible();
}

test("a screenshot pasted into Copilot reaches the driver as an image block, not a path", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);

  await pasteScreenshot(page, "Ask Copilot…");
  const region = copilotRegion(page);
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  const box = region.getByPlaceholder("Ask Copilot…");
  await box.fill("What is on this screen?");
  await capture(region, "01-ready-screenshot-chip");
  await expect(region.getByRole("button", { name: /^Send/ })).toBeEnabled();
  await box.press("Enter");

  // The turn reaches the driver with the pixels attached and no path in the words.
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("What is on this screen?")) ?? null, { timeout: 30_000 })
    .not.toBeNull();
  const turn = driverTurns(daemon.recordDir).find((candidate) => candidate.text.includes("What is on this screen?"))!;
  expect(turn.blockTypes).toContain("image");
  expect(turn.imageSha256).toEqual([PNG_SHA256]);
  expect(turn.imageMediaTypes).toEqual(["image/png"]);
  expect(turn.text).not.toMatch(/uploads[\\/]/);
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toHaveCount(0);
});

test("a queued Copilot message keeps its screenshot when it is edited and sent again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");

  await holdCopilotTurn(page, daemon.recordDir);

  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.fill("Queued with a screenshot");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();

  // Edit moves the words AND the screenshot back into the composer.
  await region.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toHaveValue("Queued with a screenshot");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toHaveCount(0);

  // Sent again once the recalled screenshot is verified, then the held turn is released: the
  // screenshot arrives as pixels.
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "release");
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Queued with a screenshot")) ?? null, { timeout: 60_000 })
    .not.toBeNull();
  const turn = driverTurns(daemon.recordDir).find((candidate) => candidate.text.includes("Queued with a screenshot"))!;
  expect(turn.imageSha256).toEqual([PNG_SHA256]);
  expect(turn.imageMediaTypes).toEqual(["image/png"]);
  expect(turn.text).not.toMatch(/uploads[\\/]/);
});

test("the eight-image cap counts chips already attached across successive pastes, and all eight are sent", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await holdCopilotTurn(page, daemon.recordDir);

  await pasteScreenshots(page, "Ask Copilot…", 7);
  await expect(region.getByRole("button", { name: /^Preview shot-/ })).toHaveCount(7);
  await pasteScreenshots(page, "Ask Copilot…", 2);
  await expect(region.getByText("A message can carry at most 8 images, so one image was not attached.")).toBeVisible();
  await expect(region.getByRole("button", { name: /^Preview shot-/ })).toHaveCount(8);

  await box.fill("Eight screenshots");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByText("8 screenshots attached")).toBeVisible();
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "release");
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Eight screenshots")) ?? null, { timeout: 60_000 })
    .not.toBeNull();
  const turn = driverTurns(daemon.recordDir).find((candidate) => candidate.text.includes("Eight screenshots"))!;
  expect(turn.imageSha256).toEqual(Array(8).fill(PNG_SHA256));
});

test("an expired screenshot is shown as unavailable when its queued message is edited, and the words survive", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await holdCopilotTurn(page, daemon.recordDir);

  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.fill("Words to keep");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();

  // The upload ages out while the message waits.
  const uploads = join(daemon.home, "uploads");
  for (const name of readdirSync(uploads)) rmSync(join(uploads, name));

  // Hold the daemon's answer to the recalled screenshot's check, so Send can be tried during it.
  let releaseCheck: () => void = () => undefined;
  const checking = new Promise<void>((resolve) => { releaseCheck = resolve; });
  await page.route(/\/api\/uploads\//, async (route) => {
    if (route.request().method() === "HEAD") await checking;
    await route.fallback();
  });
  await region.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toHaveValue("Words to keep");
  await box.press("Enter");
  // Still being checked: nothing was sent, and the words are still in the box.
  await expect(box).toHaveValue("Words to keep");
  releaseCheck();
  await expect(region.getByText(/has expired\. Remove it, then attach it again\./)).toBeVisible();
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toHaveCount(0);
  await expect(box).toHaveValue("Words to keep");
  await capture(region, "03-recalled-unavailable-screenshot");

  // Found missing: Send is refused with a reason rather than sending the words alone.
  await box.press("Enter");
  await expect(region.getByText("Remove the unavailable screenshot before sending.")).toBeVisible();
  await expect(box).toHaveValue("Words to keep");
  expect(driverTurns(daemon.recordDir).some((turn) => turn.text.includes("Words to keep"))).toBe(false);

  await region.getByRole("button", { name: `Remove ${SHOT}` }).click();
  await box.press("Enter");
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "release");
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Words to keep")) ?? null, { timeout: 60_000 })
    .not.toBeNull();
  expect(driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Words to keep"))!.imageSha256).toEqual([]);
});

test("a queued message whose upload expires before delivery never reaches the driver", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await holdCopilotTurn(page, daemon.recordDir);

  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.fill("Doomed words");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();

  // The file goes away, then the held turn ends and the outbox tries the original row.
  const uploads = join(daemon.home, "uploads");
  for (const name of readdirSync(uploads)) rmSync(join(uploads, name));
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "release");

  await expect(region.getByText(/unknown or has expired/).first()).toBeVisible({ timeout: 30_000 });
  expect(driverTurns(daemon.recordDir).some((turn) => turn.text.includes("Doomed words"))).toBe(false);
});

test("an image-only send reaches the driver as just the image", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await region.getByPlaceholder("Ask Copilot…").press("Enter");
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.blockTypes.includes("image")) ?? null, { timeout: 30_000 })
    .not.toBeNull();
  const turn = driverTurns(daemon.recordDir).find((candidate) => candidate.blockTypes.includes("image"))!;
  expect(turn.blockTypes).toEqual(["image"]);
  expect(turn.imageSha256).toEqual([PNG_SHA256]);
  expect(turn.imageMediaTypes).toEqual(["image/png"]);
});

test("a path-mode composer still delivers the upload path in the words", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const dev = await startDevDashboard(daemon);
  try {
    const task = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
      repoRoot: daemon.repo, intent: "Composer fixture", title: "Path mode fixture",
      kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign: "Will",
    } });
    expect(task.ok(), await task.text()).toBe(true);
    await page.goto(dev.origin);
    // The panel's session shown as Codex's SDK, which the shipped table maps to "path".
    const fixture = fileURLToPath(new URL("../fixtures/transcript-composer-mount.tsx", import.meta.url));
    await page.evaluate(async (path) => (await import(/* @vite-ignore */ `/@fs${path}`)).mountComposer("codex", "sdk"), fixture);
    const box = page.getByPlaceholder("Ask the fixture…");
    await expect(box).toBeVisible();
    await box.focus();
    await box.evaluate((element, [encoded, name]) => {
      const bytes = Uint8Array.from(atob(encoded!), (char) => char.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([bytes], name!, { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, [PNG, SHOT] as const);
    await expect(page.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
    await box.fill("Read this path please");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await box.press("Enter");
    await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Read this path please")) ?? null, { timeout: 30_000 })
      .not.toBeNull();
    const turn = driverTurns(daemon.recordDir).find((candidate) => candidate.text.includes("Read this path please"))!;
    expect(turn.text).toMatch(/uploads[\\/]Screenshot-2026-12-21-at-11\.26\.00-PM-[0-9a-f]{8}\.png/);
    expect(turn.blockTypes).not.toContain("image");
  } finally {
    dev.stop();
  }
});

test("a composer whose harness takes no images says so on paste and attaches nothing", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const dev = await startDevDashboard(daemon);
  try {
    const task = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
      repoRoot: daemon.repo, intent: "Composer fixture", title: "Image refusal fixture",
      kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign: "Will",
    } });
    expect(task.ok(), await task.text()).toBe(true);
    await page.goto(dev.origin);
    // The panel's own session, shown as a Gemini terminal, one of the combinations (with Factory
    // Droid's terminal) the shipped table maps to "none". Only the session's `agent` and `runtime` are overridden.
    const fixture = fileURLToPath(new URL("../fixtures/transcript-composer-mount.tsx", import.meta.url));
    await page.evaluate(async (path) => (await import(/* @vite-ignore */ `/@fs${path}`)).mountComposer("gemini", "terminal"), fixture);
    const box = page.getByPlaceholder("Ask the fixture…");
    await expect(box).toBeVisible();
    await box.focus();
    await box.evaluate((element, encoded) => {
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([bytes], "refused.png", { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, PNG);
    await expect(page.getByText("This agent cannot receive images, so the screenshot was not attached.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Preview / })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await capture(page, "02-refusal-no-chip");
  } finally {
    dev.stop();
  }
});

test("a recalled screenshot whose check fails with a server error stays unavailable and Send keeps the draft", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await holdCopilotTurn(page, daemon.recordDir);
  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.fill("Draft to keep");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();

  // The daemon answers the availability check with a server error, not a 404.
  await page.route(/\/api\/uploads\//, async (route) => {
    if (route.request().method() === "HEAD") await route.fulfill({ status: 500, body: "boom" });
    else await route.fallback();
  });
  await region.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(region.getByText(/could not be checked\. Remove it, then attach it again\./)).toBeVisible();

  const injects: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/inject")) injects.push(request.url()); });
  await box.press("Enter");
  await expect(region.getByText("Remove the unavailable screenshot before sending.")).toBeVisible();
  await expect(box).toHaveValue("Draft to keep");
  expect(injects).toEqual([]);
  expect(driverTurns(daemon.recordDir).some((turn) => turn.text.includes("Draft to keep"))).toBe(false);
});

test("a screenshot with a very long file name is sent with a 200-character name that keeps its extension", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const longName = `${"a".repeat(240)}.png`;
  const box = region.getByPlaceholder("Ask Copilot…");
  await box.focus();
  await box.evaluate((element, [encoded, name]) => {
    const bytes = Uint8Array.from(atob(encoded!), (char) => char.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], name!, { type: "image/png" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, [PNG, longName] as const);
  await expect(region.getByRole("button", { name: `Preview ${longName}` })).toBeVisible();
  await box.fill("Long name");
  const request = page.waitForRequest((candidate) => candidate.url().endsWith("/inject") && candidate.method() === "POST");
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  const body = JSON.parse((await request).postData() ?? "{}") as { images: Array<{ name: string }> };
  expect(body.images).toHaveLength(1);
  expect(body.images[0]!.name).toHaveLength(200);
  expect(body.images[0]!.name.endsWith(".png")).toBe(true);
  await expect.poll(() => driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Long name")) ?? null, { timeout: 30_000 })
    .not.toBeNull();
  expect(driverTurns(daemon.recordDir).find((turn) => turn.text.includes("Long name"))!.imageSha256).toEqual([PNG_SHA256]);
});

/** Hold Copilot's turn open and wait until it is running, so the next message queues behind it. */
async function holdCopilotTurn(page: Page, recordDir: string): Promise<void> {
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await box.fill("E2E_HOLD_TURN_UNTIL_RELEASED");
  await box.press("Enter");
  await expect(region.getByText("E2E_HOLD_TURN_UNTIL_RELEASED").first()).toBeVisible();
  // The driver has taken the held turn, so nothing of it is left in the outbox.
  await expect.poll(() => driverTurns(recordDir).some((turn) => turn.text.includes("E2E_HOLD_TURN_UNTIL_RELEASED")), { timeout: 30_000 }).toBe(true);
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toHaveCount(0);
}

/** Queue "text" with a screenshot behind a held turn, ready to be edited. */
async function queueWithScreenshot(page: Page, recordDir: string, text: string): Promise<void> {
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await holdCopilotTurn(page, recordDir);
  await pasteScreenshot(page, "Ask Copilot…");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.fill(text);
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect(region.getByRole("status").filter({ hasText: /^queued$/ })).toBeVisible();
  await expect(region.getByText("1 screenshot attached")).toBeVisible();
}

test("a recalled screenshot check that is never answered reads as unavailable after its deadline", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  await queueWithScreenshot(page, daemon.recordDir, "Unanswered check");
  // The daemon never answers the availability check.
  await page.route(/\/api\/uploads\//, async (route) => {
    if (route.request().method() !== "HEAD") await route.fallback();
  });
  await region.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toHaveValue("Unanswered check");
  await expect(region.getByText(/could not be checked in time\. Remove it, then attach it again\./)).toBeVisible({ timeout: 20_000 });
  await box.press("Enter");
  await expect(region.getByText("Remove the unavailable screenshot before sending.")).toBeVisible();
  await expect(box).toHaveValue("Unanswered check");
});

test("after an ambiguous recall the draft and the screenshot come back, and Send waits for the check", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await openConversation(page, daemon);
  const region = copilotRegion(page);
  const box = region.getByPlaceholder("Ask Copilot…");
  const bodies: Array<{ text: string; images?: Array<{ uploadId: string; name: string }> }> = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/inject") && request.method() === "POST") bodies.push(JSON.parse(request.postData() ?? "{}"));
  });
  await queueWithScreenshot(page, daemon.recordDir, "Ambiguous recall");
  const original = bodies.find((body) => body.text === "Ambiguous recall")!.images![0]!;
  bodies.length = 0;
  // The recall's acknowledgement never arrives, so the composer restores from the row it holds.
  await page.route(/\/pending-turns\/[^/]+\/recall$/, (route) => route.abort());
  let releaseCheck: () => void = () => undefined;
  const checking = new Promise<void>((resolve) => { releaseCheck = resolve; });
  await page.route(/\/api\/uploads\//, async (route) => {
    if (route.request().method() === "HEAD") await checking;
    await route.fallback();
  });
  await region.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toHaveValue("Ambiguous recall");
  await expect(region.getByRole("button", { name: `Preview ${SHOT}` })).toBeVisible();
  await box.press("Enter");
  await expect(box).toHaveValue("Ambiguous recall");
  expect(bodies).toEqual([]);
  releaseCheck();
  await expect(region.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await box.press("Enter");
  await expect.poll(() => bodies.length, { timeout: 15_000 }).toBe(1);
  // The resend carries the words AND the original screenshot, not the words alone.
  expect(bodies[0]!.text).toBe("Ambiguous recall");
  expect(bodies[0]!.images).toEqual([original]);
});

test("the fallback composer's Edit explains where to edit a message with screenshots and leaves it queued", async ({ dashboard: page, daemon }) => {
  // The queued message is pinned in the mounted bar, so no steering timer can take the row away
  // while the assertions run.
  const dev = await startDevDashboard(daemon);
  try {
    await page.goto(dev.origin);
    await openConversation(page, daemon);
    const recalls: string[] = [];
    page.on("request", (request) => { if (request.url().endsWith("/recall")) recalls.push(request.url()); });
    const pinned = {
      id: "pinned-screenshot-turn", noteKey: "pinned", seq: 0, text: "Keep my screenshot", state: "queued", revision: 0,
      createdAt: 1, updatedAt: 1, claimedAt: null, lastError: null,
      images: [{ uploadId: "pinned.png", name: SHOT }],
    };
    const fixture = fileURLToPath(new URL("../fixtures/action-bar-queue-mount.tsx", import.meta.url));
    await page.evaluate(async ({ path, turn }) => (await import(/* @vite-ignore */ `/@fs${path}`)).mountActionBar(turn), { path: fixture, turn: pinned });
    const row = page.locator(".compose-pending").filter({ hasText: "Keep my screenshot" });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByText("This message carries screenshots. Edit it in the conversation's reply box.")).toBeVisible();
    await expect(row).toBeVisible();
    expect(recalls).toEqual([]);
  } finally {
    dev.stop();
  }
});
