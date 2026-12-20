import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { REMOTE_CONTROL_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

/**
 * The phone inbox (`remote-control` preview, Phase 5 of docs/plans/remote-control-sdk-sessions):
 * from turns the operator types on the phone, the agent lists and answers the session's own inbox
 * card, and a tool call that needs approval is declined and relayed, approved from the phone, and
 * runs exactly once on the retry. The answered cards carry the picked mock-up view 6 line,
 * "Answered via Remote Control (Android)", with the phone prompt.
 *
 * The CLI is the e2e fake (`fake-claude.mjs`): a `remote-control-phone-prompt.json` with `steps`
 * makes it type the phone prompt the way the real CLI reports one, then call the real Mission MCP
 * tools (`remote_inbox_list`, `remote_inbox_answer`, `request_input`) and raise `can_use_tool`
 * asks inside that turn, recording each result. Nothing reaches claude.ai or spends a token.
 */

const EVIDENCE_TOPIC = "remote-control-phone-inbox";
const EVIDENCE = artifactsDir(EVIDENCE_TOPIC);
const TASK = "prepare the users table migration test";
const QUESTION = "Which database should the migration test use?";
const COMMAND = { command: "npm run migrate:test", description: "Run the migration test" };

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/${EVIDENCE_TOPIC}/${name}.png`);
}

interface SessionView { id: string; state: string; remoteControl?: { state: string } }
interface ReviewView {
  id: string;
  sessionId: string;
  title: string;
  status: string;
  resolvedBy?: string | null;
  decisions?: Array<{ id: string; options: Array<{ id: string; label: string }> }> | null;
  via?: { channel: string; promptText: string; clientPlatform: string | null } | null;
}
type StepResult = { turn: string; step: number; tool?: string; text?: string; isError?: boolean;
  permission?: string; behavior?: string; message?: string | null; ran?: boolean };

async function onlySession(daemon: DaemonHandle): Promise<SessionView> {
  const response = await fetch(`${daemon.baseURL}/api/sessions`);
  return (await response.json() as SessionView[])[0]!;
}

async function reviews(daemon: DaemonHandle): Promise<ReviewView[]> {
  const response = await fetch(`${daemon.baseURL}/api/reviews`);
  return await response.json() as ReviewView[];
}

async function review(daemon: DaemonHandle, id: string): Promise<ReviewView> {
  const response = await fetch(`${daemon.baseURL}/api/reviews/${id}`);
  return await response.json() as ReviewView;
}

/** Type one scripted phone turn and wait for its steps' results and its end. */
async function phoneTurn(daemon: DaemonHandle, text: string, steps: unknown[]): Promise<StepResult[]> {
  const results = join(daemon.recordDir, "remote-control-phone-results.jsonl");
  const read = (): StepResult[] => existsSync(results)
    ? readFileSync(results, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as StepResult)
    : [];
  writeFileSync(join(daemon.recordDir, "remote-control-phone-prompt.json"), JSON.stringify({ text, platform: "android", steps }));
  await expect.poll(() => read().filter((result) => result.turn === text).length, { timeout: 30_000 }).toBe(steps.length);
  await expect.poll(async () => (await onlySession(daemon)).state, { timeout: 30_000 }).toBe("idle");
  return read().filter((result) => result.turn === text);
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

async function chatView(page: Page, card: Locator): Promise<void> {
  const toggle = card.locator(".detail-tabs").getByRole("button", { name: "Conversation view" });
  if ((await toggle.getAttribute("aria-label")) === "Conversation view: Chat") return;
  await toggle.click();
  await page.getByRole("menuitemradio", { name: "Chat" }).click();
  await expect(toggle).toHaveAttribute("aria-label", "Conversation view: Chat");
}

test.describe("the phone inbox", () => {
  test("a phone turn lists and answers the session's card, and a declined tool call is approved from the phone and runs once", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    await dispatch(page, daemon);

    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    await expect(card).toContainText("Agent SDK");
    await expect.poll(async () => (await onlySession(daemon)).state, { timeout: 30_000 }).toBe("idle");
    const sessionId = (await onlySession(daemon)).id;

    await card.getByRole("switch", { name: "Remote Control" }).click();
    await page.getByRole("dialog", { name: /^Turn on Remote Control/ }).getByRole("button", { name: "Turn on Remote Control" }).click();
    await expect(card.getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();

    // 1. A phone turn asks the agent to raise a question: with Remote Control on it is filed at
    //    once (D14), so the phone turn is never held on it.
    const [asked] = await phoneTurn(daemon, "ask me which database to use", [
      { tool: "request_input", arguments: { question: QUESTION, options: [{ label: "Staging" }, { label: "Local" }] } },
    ]);
    expect(asked!.isError).toBe(false);
    expect(asked!.text).toContain("Filed, not answered");
    const question = (await reviews(daemon)).find((r) => r.sessionId === sessionId && r.title === QUESTION)!;
    expect(question.status).toBe("pending");
    const staging = question.decisions![0]!.options.find((option) => option.label === "Staging")!;

    // 2. "Anything waiting?": an answer before the card was shown to a phone turn is refused; the
    //    list shows it, and an answer in the turn that showed it is refused too (the operator has
    //    not seen it yet). "Use staging", the operator's next message, is accepted as theirs.
    const pick = { id: question.id, action: "answer", selections: [{ decisionId: question.decisions![0]!.id, selected: [staging.id] }] };
    const listSteps = await phoneTurn(daemon, "anything waiting for me?", [
      { tool: "remote_inbox_answer", arguments: pick },
      { tool: "remote_inbox_list" },
      { tool: "remote_inbox_answer", arguments: pick },
    ]);
    expect(listSteps[0]!.isError).toBe(true);
    expect(listSteps[0]!.text).toContain("was not shown in a Remote Control turn");
    expect(listSteps[1]!.text).toContain(question.id);
    expect(listSteps[1]!.text).toContain(QUESTION);
    expect(listSteps[2]!.isError).toBe(true);
    expect(listSteps[2]!.text).toContain("first shown in this turn");
    expect((await review(daemon, question.id)).status).toBe("pending");
    const ANSWER_PROMPT = "use staging";
    const answerSteps = await phoneTurn(daemon, ANSWER_PROMPT, [{ tool: "remote_inbox_answer", arguments: pick }]);
    expect(answerSteps[0]!.isError).toBe(false);
    // The selection alone reaches the asker as the chosen option.
    expect(answerSteps[0]!.text).toContain("Staging");
    await expect.poll(async () => (await review(daemon, question.id)).via?.clientPlatform, { timeout: 30_000 }).toBe("android");
    const answered = await review(daemon, question.id);
    expect(answered.status).toBe("answered");
    expect(answered.resolvedBy).toBe("human");
    expect(answered.via?.promptText).toBe(ANSWER_PROMPT);

    // The conversation's answered card keeps "you answered" and gains the Remote Control line.
    await chatView(page, card);
    const answeredCard = card.locator(".review-answer").filter({ hasText: QUESTION });
    await expect(answeredCard).toBeVisible({ timeout: 30_000 });
    await expect(answeredCard.locator(".review-answer-who")).toContainText(/you answered/i);
    await expect(answeredCard.getByText("Answered via Remote Control (Android)", { exact: true })).toBeVisible();
    await expect(answeredCard.getByText(`“${ANSWER_PROMPT}”`)).toBeVisible();
    await capture(answeredCard, "01-answered-question-card");

    // 3. A tool call that needs approval in a phone turn is declined at once and relayed.
    const [declined] = await phoneTurn(daemon, "run the migration test", [{ permission: { tool: "Bash", input: COMMAND } }]);
    expect(declined!.behavior).toBe("deny");
    expect(declined!.ran).toBe(false);
    const cardId = /as card ([0-9a-f-]{36})/.exec(declined!.message ?? "")?.[1];
    expect(cardId, declined!.message ?? "").toBeTruthy();
    expect(declined!.message).toContain("remote_inbox_answer");
    const approval = await review(daemon, cardId!);
    expect(approval.status).toBe("pending");
    expect(approval.title).toBe("Allow Bash?");
    // The phone turn was not held: the session went back to idle with the card still open.
    expect((await onlySession(daemon)).state).toBe("idle");

    // 4. "Yes", the operator's next message: the phone answers the relayed card (filed in the
    //    earlier phone turn, so already shown), and the retry runs once. A second identical call
    //    asks again.
    const YES = "yes, run it";
    const retried = await phoneTurn(daemon, YES, [
      { tool: "remote_inbox_answer", arguments: { id: cardId, action: "answer", selections: [{ decisionId: "remote-approval", selected: ["allow"] }] } },
      { permission: { tool: "Bash", input: { description: COMMAND.description, command: COMMAND.command } } },
      { permission: { tool: "Bash", input: COMMAND } },
    ]);
    expect(retried[0]!.isError).toBe(false);
    expect(retried[0]!.text).toContain("make exactly the same call again");
    expect(retried[1]!.behavior).toBe("allow");
    expect(retried[2]!.behavior).toBe("deny");
    expect(retried.filter((result) => result.ran).length).toBe(1);

    await expect.poll(async () => (await review(daemon, cardId!)).via?.clientPlatform, { timeout: 30_000 }).toBe("android");
    const approvedCard = card.locator(".review-answer").filter({ hasText: "Allow Bash?" }).first();
    await expect(approvedCard).toBeVisible({ timeout: 30_000 });
    await expect(approvedCard.getByText("Answered via Remote Control (Android)", { exact: true })).toBeVisible();
    await expect(approvedCard.getByText(`“${YES}”`)).toBeVisible();
    await approvedCard.scrollIntoViewIfNeeded();
    await capture(approvedCard, "02-approval-answered-from-phone");
  });
});
