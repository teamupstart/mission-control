import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { api, capture, enable, prepare, repliesGroup, replyState, send, setFlag, test } from "../fixtures/voice-replies.ts";
import type { VoiceReplyItem } from "../../src/shared/voice-replies.ts";
import type { Session } from "../../src/shared/types.ts";

/**
 * Reply briefs (`reply-briefs`), the preview where an agent writes what the operator reads first.
 *
 * - Every reply here is sent by the fake agent through the real `spoken_reply` tool, whose `brief`
 *   exists only because its session started with the preview on.
 * - A long reply opens on its brief and a short one shows as written. A conversation opens on the
 *   newest brief, with each earlier reply on one line that opens to its text. None of it marks
 *   anything read, and turning the preview off brings the earlier cards back without a reload.
 */

const BOARD = {
  writtenAnswer: [
    "The board is slow because it loads every finished task before it draws anything.",
    "| Step | Time |\n| --- | --- |\n| Load finished tasks | 1.9 s |\n| Load open tasks | 0.2 s |",
    "However, no single change caused it. The list failed to stay small, and nobody noticed.",
    "I looked at three fixes:",
    "- Load 20 finished tasks, then more as you scroll.\n- Draw open tasks first, but the column jumps.\n- Archive old tasks, which removes them from search.",
    "I haven't changed anything yet, so nothing is at risk.",
    "The timings are from three loads and cannot be exact.",
    "I'd do the first one. Should I go ahead?",
  ].join("\n\n"),
  brief: {
    outcome: "The board is slow because it loads all 2,140 finished tasks before it draws anything.",
    needsYou: "Say whether to load [20 at a time](https://example.com/plan) instead.",
    watchOut: "Searching the Done column would then take a moment longer.",
  },
};
const FAILED = {
  writtenAnswer: "The release build failed on the signing step. The certificate expired on Friday, so nothing was published.",
  brief: { outcome: "The release build failed because the signing certificate expired.", needsYou: "Add a new certificate to the keychain." },
};
const UPLOADING = {
  writtenAnswer: "The new certificate works. Signing passed and the build is uploading now.\n\n#### Still to do\n\n- Check the download page\n- Publish the notes",
};

/** Ask Finch for one reply, which the fake agent sends with `spoken_reply` as given. */
async function answer(daemon: DaemonHandle, session: Session, payload: { writtenAnswer: string; brief?: object }): Promise<string> {
  const id = await send(daemon, session, "E2E_SPOKEN_REPLY:" + JSON.stringify(payload));
  await expect.poll(() => replyState(daemon, id), { timeout: 30_000 }).toBe("filed");
  return id;
}

async function openToRead(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Inbox, / }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  await inbox.getByRole("tab", { name: /To read/ }).click();
  return inbox;
}

const unread = async (daemon: DaemonHandle) => (await api<{ replies: VoiceReplyItem[] }>(daemon, "/api/voice/replies")).replies.length;

/** Replies filed for every request, and Finch started with the preview on, so its tool offers `brief`. */
async function withFinch(page: Page, daemon: DaemonHandle, run: (session: Session) => Promise<void>): Promise<void> {
  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "reply-briefs", true);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await run((await prepare(page, daemon)).session);
  } finally {
    await speaker.exit();
  }
}

test.describe.configure({ mode: "parallel" });

test("the preview is turned on in Settings, which says what it changes", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "focused-inbox", true);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("button", { name: "Reply briefs: off" }).click();
  await expect(page.getByRole("button", { name: "Reply briefs: on" })).toBeVisible();
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  await expect(page.getByText(/Long single Replies open on the agent's brief, a conversation of several opens on the newest one's brief, and other Replies show as written/)).toBeVisible();
  await expect(page.getByText(/^Not used while Reply briefs is on: conversations open on the newest reply/)).toBeVisible();
  await setFlag(daemon, "report-briefs", true);
  await expect(page.getByText(/Reports and long single Replies open on the agent's brief, a conversation of several Replies opens on the newest one's brief, and everything else shows as written/)).toBeVisible();
  await expect(page.getByRole("radio", { name: "Concise" })).toHaveAccessibleDescription(/^Shorter list rows\. /);
  await capture("reply-briefs", page.locator(".settings-pane"), "8-settings-focused-on");

  // Without Focused Inbox the switch does nothing, and Settings offers and claims nothing about it.
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", false);
  await expect(page.getByRole("heading", { name: "Inbox categories" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Concise" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Automatic Inbox summaries" })).toHaveCount(0);
  await expect(page.getByText(/agent's brief|Reply briefs/)).toHaveCount(0);
  await capture("reply-briefs", page.locator(".settings-pane"), "9-settings-focused-off");
});

test("a long reply opens on its agent's brief and a short one shows as written", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await withFinch(page, daemon, async (session) => {
    // One short reply with a brief: the text itself is what the operator reads.
    await answer(daemon, session, FAILED);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const inbox = await openToRead(page);
    const row = repliesGroup(inbox).getByRole("option");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("The release build failed because the signing certificate expired.");
    await expect(row).toContainText("For you: Add a new certificate to the keychain.");
    await row.click();
    const single = inbox.getByRole("article", { name: /^Reply: / });
    await expect(single).toContainText(FAILED.writtenAnswer);
    await expect(single.getByRole("term")).toHaveCount(0);
    await expect(single.getByRole("button", { name: /Full reply|Show full text|Show the rest/ })).toHaveCount(0);
    await capture("reply-briefs", inbox, "1-short-reply-as-written");
    await single.getByRole("button", { name: "Mark read" }).click();
    await expect.poll(() => unread(daemon)).toBe(0);
    // Clearing the last item with the card's default closes the inbox.
    await expect(inbox).toBeHidden();
    await openToRead(page);

    // One long reply: the brief, with the whole reply a press away from the keyboard.
    await answer(daemon, session, BOARD);
    await expect(row).toContainText("For you: Say whether to load 20 at a time instead.");
    await row.click();
    await expect(single.getByRole("term")).toHaveText(["For you", "Watch out"]);
    await expect(single).toContainText(BOARD.brief.outcome);
    await expect(single.getByRole("link", { name: "20 at a time" })).toHaveAttribute("href", "https://example.com/plan");
    await expect(single).not.toContainText("no single change caused it");
    await expect(single.getByRole("region", { name: "Exceptions and caveats" })).toHaveCount(0);
    await capture("reply-briefs", inbox, "2-long-reply-brief");
    await single.getByRole("button", { name: "Full reply", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(single.getByRole("table")).toBeVisible();
    await expect(single).toContainText(BOARD.brief.outcome);
    await expect(single.getByRole("button", { name: "Hide full reply" })).toBeFocused();
    await capture("reply-briefs", inbox, "3-long-reply-open");
    expect(await unread(daemon)).toBe(1);
  });
});

test("a conversation opens on the newest brief, and the preview turns off live", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await withFinch(page, daemon, async (session) => {
    // Three replies in one conversation: the newest brief, then the earlier ones, newest first.
    await answer(daemon, session, FAILED);
    await answer(daemon, session, UPLOADING);
    await answer(daemon, session, BOARD);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const inbox = await openToRead(page);
    const row = repliesGroup(inbox).getByRole("option");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("3 unread replies");
    await expect(row).toContainText("For you: Say whether to load 20 at a time instead.");
    await row.click();
    const group = inbox.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await expect(group.getByRole("term")).toHaveText(["For you", "Watch out"]);
    await expect(group).toContainText(BOARD.brief.outcome);
    const earlier = group.getByRole("region", { name: "Earlier replies" });
    await expect(earlier.getByRole("listitem")).toHaveCount(2);
    await expect(earlier.getByRole("listitem").nth(0)).toContainText("The new certificate works.");
    await expect(earlier.getByRole("listitem").nth(1)).toContainText("For you: Add a new certificate to the keychain.");
    await expect(group.getByText("nothing was published")).toBeHidden();
    await expect(group).not.toContainText("Conflicting updates");
    await expect(group).not.toContainText(/local preview|AI summary|Automatic summaries are on/i);
    await expect(group.getByRole("region", { name: "References" })).toHaveCount(0);
    await capture("reply-briefs", inbox, "4-conversation");

    // An earlier reply opens in place, and reading it marks nothing.
    await earlier.getByText(FAILED.brief.outcome).click();
    await expect(group.getByText(FAILED.writtenAnswer)).toBeVisible();
    await expect(group.getByRole("button", { name: "Mark 3 read" })).toBeVisible();
    await capture("reply-briefs", inbox, "5-conversation-earlier-open");

    // The opened text is drawn as any reply's is: the list of earlier replies does not restyle it.
    await earlier.getByText("The new certificate works.").first().click();
    const list = earlier.getByRole("listitem").filter({ hasText: /^Publish the notes$/ }).locator("..");
    await expect(list).toBeVisible();
    await expect(list).not.toHaveCSS("list-style-type", "none");
    expect(await list.evaluate((node) => Number.parseFloat(getComputedStyle(node).paddingLeft))).toBeGreaterThan(0);
    expect(await earlier.getByRole("heading", { name: "Still to do" }).evaluate((node) => getComputedStyle(node).color))
      .not.toBe(await earlier.getByRole("heading", { name: "Earlier", exact: true }).evaluate((node) => getComputedStyle(node).color));
    await capture("reply-briefs", inbox, "5b-earlier-list-open");
    expect(await unread(daemon)).toBe(3);

    // Narrow: nothing spills sideways.
    await page.setViewportSize({ width: 620, height: 800 });
    await expect(group).toContainText(BOARD.brief.watchOut);
    expect(await group.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await capture("reply-briefs", inbox, "6-conversation-narrow");
    await page.setViewportSize({ width: 1280, height: 800 });

    // Off: the same open card and row go back to the extracted summary, without a reload.
    await setFlag(daemon, "reply-briefs", false);
    await expect(group).toContainText("Local preview");
    await expect(group.getByRole("region", { name: "Exceptions and caveats" })).toBeVisible();
    await expect(group.getByRole("term")).toHaveCount(0);
    await expect(row).not.toContainText("For you:");
    await capture("reply-briefs", inbox, "7-preview-off");
  });
});
