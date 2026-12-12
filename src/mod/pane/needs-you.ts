import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { viewBuilder, type ViewBuilder } from "./builder.ts";
import { addChrome, askLabel, rowBudget } from "./chrome.ts";
import type { PaneController } from "./controller.ts";
import { rowKey } from "./controller.ts";
import { capped, drawRepoGroups, moreLine, partitionByRepo, repoTag, thisRepoName } from "./groups.ts";
import { nameSpans, nameText } from "./names.ts";
import { span, STATE_GLYPH, type PaneSpan } from "./roles.ts";
import { clip, formatAge, plain, wrap } from "./text.ts";
import type { PaneProps, TabRenderer } from "./types.ts";

const DASHBOARD_POINTER = "Decide this in the Mission Control dashboard; it is not sent from here.";

export const renderNeedsYouTab: TabRenderer = (_host, props) => {
  const b = viewBuilder("needs-you", props.placement);
  addChrome(b, props);
  const ctl = props.ctl;
  if (!ctl) {
    b.text("Mission Control is connecting.", "meta");
    return b.build();
  }
  if (ctl.view().chat) {
    drawChat(b, props, ctl);
    return b.build();
  }
  drawList(b, props, ctl);
  return b.build();
};

/** A task question and a resident's request open the same way: options, text field, chat. */
export function isQuestionLike(kind: string): boolean {
  return kind === "question" || kind === "resident-request";
}

function glyphSpan(item: HomeDispatchInboxItem): PaneSpan {
  const g = STATE_GLYPH[item.state === "blocked" ? "blocked" : "waiting"];
  return span(g.glyph, g.role);
}

function hintFor(item: HomeDispatchInboxItem | undefined): string {
  const chat = " · c chat";
  const pending = item?.pending;
  // A row the pane does not decide draws no chat button, so its footer does not offer one.
  if (!pending || pending.dashboardOnly) return "↑↓ move";
  if (isQuestionLike(pending.kind)) return `↑↓ move · ${pending.options?.length ? "1-9 answer" : "type an answer"}${chat}`;
  if (pending.kind === "plan" && pending.revisionHash) return `↑↓ move · Enter approve · m changes${chat}`;
  return "↑↓ move";
}

function drawList(b: ViewBuilder, props: PaneProps, ctl: PaneController): void {
  const items = ctl.needsYou();
  const cols = props.bodyColumns;
  const open = ctl.focused();
  b.row([span("Needs you", "strong"), span(` · ${items.length}`, "meta")], []);
  if (items.length === 0) {
    b.text(ctl.inbox() ? "Nothing needs you right now." : "Waiting for Mission Control.", "meta");
    b.hint("t tasks");
    return;
  }
  const now = props.now ?? Date.now();
  const budget = rowBudget(props);
  const groups = partitionByRepo(items);
  drawRepoGroups(b, groups, thisRepoName(ctl, items), (rows, other) => {
    // The cap is per group, so a long other-repos list never pushes this repo's rows out of view. The open row
    // always draws, even past the cap, so a focus never lands on nothing.
    const shown = capped(rows, budget);
    const pinned = open && rows.includes(open) && !shown.includes(open) ? open : null;
    if (pinned) shown.push(pinned);
    for (const item of shown) {
      const isOpen = item.taskId === open?.taskId;
      const left = [glyphSpan(item), span(" "), ...nameSpans(item, cols - 24)];
      const where = other ? `${repoTag(item)} · ` : "";
      const right = [span(`${where}${askLabel(item)} · ${formatAge(now - item.changedAt)}`, "meta")];
      b.button({
        label: `${nameText(item, cols - 24)}`,
        key: rowKey(item.taskId),
        owner: item.taskId,
        group: "row",
        ...(isOpen ? { open: true as const } : {}),
        plain: true,
        spans: left,
        right,
        press: () => ctl.select(item.taskId),
      });
      if (isOpen) drawOpen(b, props, ctl, item);
    }
    moreLine(b, rows.length - shown.length);
  });
  b.hint(hintFor(open));
}

/** The open item's text: all of it docked, and a few lines inline, where the pane has little room. */
function wrapped(text: string, cols: number, props: PaneProps): string[] {
  const lines = wrap(text, cols);
  const room = props.placement === "dock" ? 24 : 4;
  return lines.length > room ? [...lines.slice(0, room - 1), lines[room - 1]! + "…"] : lines;
}

function drawOpen(b: ViewBuilder, props: PaneProps, ctl: PaneController, item: HomeDispatchInboxItem): void {
  const cols = props.bodyColumns - 2;
  const pending = item.pending;
  const indent = (line: string): PaneSpan[] => [span(`  ${line}`)];
  const ask = pending ? { taskId: item.taskId, reviewId: pending.reviewId } : null;
  const chat = [{ label: "c chat", hotkey: "c", press: () => ctl.openChat(item.taskId) }];
  const chatButtons = (): void => {
    for (const c of chat) b.button({ label: c.label, hotkey: c.hotkey, group: "action", owner: item.taskId, key: `act:${item.taskId}:chat`, dim: true, press: c.press });
  };

  if (!pending || pending.dashboardOnly) {
    // A blocked run, or a review the pane does not decide: shown, never sent from here.
    for (const line of wrap(pending?.summary ?? pending?.question ?? item.run?.blockedReason ?? "This task is blocked.", cols)) b.text(indent(line));
    b.text(indent(DASHBOARD_POINTER).map((s) => ({ ...s, role: "meta" as const })));
    if (pending?.link) b.text([span(`  Open: ${plain(pending.link)}`, "meta")]);
    return;
  }

  if (isQuestionLike(pending.kind) && ask) {
    for (const line of wrapped(pending.question ?? "", cols, props)) b.text(indent(line));
    const options = pending.options ?? [];
    // Digits answer the open item: the answer buttons share one row under its question.
    options.slice(0, 9).forEach((option, index) => {
      b.button({
        label: `${index + 1} ${clip(plain(option), cols - 4)}`,
        key: `act:${item.taskId}:${index + 1}`,
        owner: item.taskId,
        hotkey: String(index + 1),
        group: "action",
        press: () => ctl.answer(ask, { option }),
      });
    });
    chatButtons();
    if (pending.allowsText) {
      // The text field comes after every option button, so the options take focus first.
      b.input({
        key: `answer-text:${item.taskId}`,
        placeholder: options.length > 0 ? "Or write an answer" : "Write an answer",
        value: ctl.view().draft,
        submitLabel: "send",
        onInput: (value) => ctl.setDraft(value),
        onSubmit: (value) => ctl.answer(ask, { text: value }),
      });
    } else if (options.length === 0) {
      b.text(indent(DASHBOARD_POINTER).map((s) => ({ ...s, role: "meta" as const })));
    }
    return;
  }

  if (pending.kind === "plan" && ask && pending.revisionHash) {
    for (const line of wrapped(pending.summary ?? "", cols, props)) b.text(indent(line));
    const revision = pending.revisionHash.slice(0, 8);
    b.text([span(`  Revision ${revision}`, "meta")]);
    const shown = { ...ask, revisionHash: pending.revisionHash };
    // No hotkey on approval: it is reached by focus and confirmed with Enter, never by one stray key.
    b.button({ label: `Approve rev ${revision}`, key: `act:${item.taskId}:approve`, owner: item.taskId, group: "action", primary: true, press: () => ctl.approve(shown) });
    b.button({ label: "m Request changes", key: `act:${item.taskId}:changes`, owner: item.taskId, hotkey: "m", group: "action", press: () => ctl.toggleChanges() });
    chatButtons();
    if (ctl.view().changing) {
      b.input({
        key: `changes-text:${item.taskId}`,
        placeholder: "What should change?",
        value: ctl.view().draft,
        submitLabel: "send",
        onInput: (value) => ctl.setDraft(value),
        onSubmit: (value) => ctl.requestChanges(shown, value),
      });
    }
    return;
  }

  for (const line of wrap(pending.summary ?? pending.question ?? "", cols)) b.text(indent(line));
  b.text([span(`  ${DASHBOARD_POINTER}`, "meta")]);
  if (pending.link) b.text([span(`  Open: ${plain(pending.link)}`, "meta")]);
}

/** Chat inside Needs you (extras): the question pinned on top, the worker named, a visible Back. */
function drawChat(b: ViewBuilder, props: PaneProps, ctl: PaneController): void {
  const chat = ctl.view().chat;
  if (!chat) return;
  const cols = props.bodyColumns;
  const item = ctl.inbox()?.items.find((i) => i.taskId === chat.taskId);
  b.button({ label: "b Back", key: "chat:back", group: "nav", hotkey: "b", plain: true, press: () => ctl.leaveChat() });
  b.row(
    [span("Chat with ", "meta"), ...(item ? nameSpans(item, cols - 24) : [span("this worker", "strong")])],
    [span("Esc or b to go back", "meta")],
  );
  if (chat.pinned) {
    b.text([span("▲ ", "waiting"), span(clip(chat.pinned.question, cols * 2), "strong")]);
    if (chat.pinned.options.length > 0) b.text([span(`  ${chat.pinned.options.map((o, i) => `${i + 1} ${plain(o)}`).join("  ")}`, "meta")]);
  }
  if (chat.load === "off" || chat.load === "unavailable") b.text(chat.problem ?? "Chat is not available.", "blocked");
  else if (chat.load === "loading") b.text("Reading the conversation...", "meta");
  else if (chat.problem) b.text(chat.problem, "blocked");
  const room = props.placement === "dock" ? 14 : 5;
  for (const m of chat.messages.slice(-room)) {
    const who = m.role === "user" ? "you" : "worker";
    for (const [i, line] of wrap(m.text, cols - 10).slice(0, 3).entries()) b.text([span(i === 0 ? `${who.padEnd(7)}` : "       ", m.role === "user" ? "meta" : "running"), span(line)]);
  }
  if (chat.canMessage) {
    b.input({
      key: `chat-text:${chat.taskId}`,
      placeholder: "Message the worker",
      value: ctl.view().draft,
      submitLabel: "send",
      onInput: (value) => ctl.setDraft(value),
      onSubmit: (value) => ctl.sendChat(value),
    });
  } else {
    b.text("This worker cannot take a message right now.", "meta");
  }
  b.hint("Enter send · b back · Esc back");
}
