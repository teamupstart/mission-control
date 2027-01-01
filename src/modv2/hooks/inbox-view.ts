import { AGENT_IDENTITY } from "@shared/agent.ts";
import { span, type PaneSpan } from "../../mod/pane/roles.ts";
import { clip, plain } from "../../mod/pane/text.ts";
import type { PaneButton, PaneInput, PaneNode } from "../../mod/pane/types.ts";
import type { HomeDispatchInboxItem, HomeDispatchResident } from "@shared/home-dispatch.ts";
import { isWorkflowItemId } from "@shared/home-dispatch-inbox.ts";
import { backlogCard, cardColumns, needsYouCard, residentCard, sessionCard, waitingOn, withKeycap, type InboxCard } from "./inbox-card.ts";
import {
  INBOX_TABS,
  answerable,
  approvable,
  askKey,
  followedItem,
  residentActions,
  shortRevision,
  tabCount,
  takesSeveral,
  type InboxSections,
  type InboxTab,
  type ResidentAction,
} from "./inbox-model.ts";
import { formNodes, formOf, type FormActions, type FormProgress } from "./inbox-form.ts";
import { NO_FIX_PROGRESS, fixNodes, type FixActions, type FixProgress } from "./inbox-fixes.ts";
import { activityLine, activityTurns, followedActivity, type ChatLive } from "./inbox-activity.ts";
import { launchCard, type LaunchActions, type LaunchCard, type LaunchCardState } from "./inbox-launch.ts";
import { transcriptBlocks, type TranscriptBlock } from "./inbox-transcript.ts";
import { BUILD_COMMAND, LOAD_COMMAND } from "./version.ts";

/** What binds the shortcut chords. Setup does not install v2 in this release, so this stays a name only the sheet shows. */
const SETUP_COMMAND = "mctl setup";
import { SCREEN_COMMANDS, keycap, shortcutsFor, slotCommand, type HeadlessShortcut } from "@shared/headless-shortcuts.ts";

/**
 * What the inbox pane draws, as plain data: the tabbed list of cards, or one followed session. Pure,
 * so a test reads the whole pane without the engine; `inbox-draw.ts` turns these nodes into elements.
 */

/**
 * v1's pane nodes, plus what the inbox adds: a link that opens the dashboard, a card (pressable in
 * the list, a plain header while following), one block of a followed conversation with the name of
 * the agent that wrote it, and the composer in its prompt box. A Needs you card that the pane can
 * answer or decide carries its controls, drawn inside its border. `activity` is what a followed
 * agent is doing now, its first span the glyph, which turns while `working` is set.
 */
export type InboxNode =
  | PaneNode
  | { kind: "link"; href: string; label: string }
  | { kind: "card"; card: InboxCard; press: (() => void) | null; controls?: PaneNode[] }
  | { kind: "block"; block: TranscriptBlock; agent: string }
  | { kind: "activity"; spans: PaneSpan[]; working: boolean }
  | { kind: "launch"; card: LaunchCard }
  | { kind: "composer"; input: PaneInput };

/** `outdated`: the daemon needs a newer mod than this one (`version.ts`), so nothing is read. */
export type Health = "connecting" | "live" | "down" | "unauthorized" | "off" | "outdated";

/** The conversation one followed session has, as far as the pane has read it. */
export interface ChatSnapshot {
  taskId: string;
  title: string;
  messages: Parameters<typeof transcriptBlocks>[0];
  /** null until the first read answers. */
  canMessage: boolean | null;
  /** The session is gone: the conversation stays readable and nothing can be sent. */
  ended: boolean;
  /** The last read's live state, elapsed time and subagents; null until the first read answers. */
  live: ChatLive | null;
  error: string | null;
  sending: boolean;
  draft: string;
  /** "Added by Mission Control", once the conversation has shown a dispatched task's launch turn. */
  launch?: LaunchCardState | null;
}

export interface InboxSnapshot {
  health: Health;
  sections: InboxSections | null;
  dashboardUrl: string | null;
  tab: InboxTab;
  /** When the list was read, by the engine's clock; how long something has waited is measured from it. */
  now: number;
  chat: ChatSnapshot | null;
  /** One line the person should read now: a send that failed, a send that landed. */
  notice: { tone: "ok" | "error"; text: string; /** The card it is about, so it is drawn under that card. */ taskId?: string } | null;
  /** The ask (`reviewId`) whose answer is on its way, if any. */
  answering: string | null;
  /** What the person has typed under each Needs you question, by `reviewId`. */
  answerDrafts: ReadonlyMap<string, string>;
  /** The options chosen so far for each question that takes several, by `reviewId`. */
  picks?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The plan (`askKey`) whose "What should change?" field is open, if any. */
  changing: string | null;
  /** What the person has typed as changes to each plan, by `askKey`: feedback is for one revision. */
  changeDrafts: ReadonlyMap<string, string>;
  /** Where the person is in each multi-decision form they are answering, by `reviewId`. */
  forms?: ReadonlyMap<string, FormProgress>;
  /** The resident (`runId`) whose run now, pause or resume is on its way, if any. */
  acting: string | null;
  /** What the person has chosen for the workflow fixes on offer. Absent reads as nothing chosen. */
  fixes?: FixProgress;
  /** The keyboard shortcuts, or null while the Headless mode flag is off: no keycaps and no sheet. */
  shortcuts: ShortcutsSnapshot | null;
}

export interface ShortcutsSnapshot {
  /** The chord each shortcut command is bound to, as the person bound it; a command bound nowhere is absent. */
  chords: ReadonlyMap<string, string>;
  /** Whether the shortcut sheet shows in place of the list. */
  sheet: boolean;
  /** The `one-press-shortcuts` preview: the pane is Sessions, its Needs you tab is Inbox, and screens have one combination. */
  onePress?: boolean;
}

/** A conversation the pane follows: a task's session or a resident's. */
export interface FollowTarget {
  taskId: string;
  title: string;
}

/** A resident an action is for, by its run, and its name for the notice. */
export interface ResidentTarget {
  runId: string;
  name: string;
}

/** The ask an answer is for: the task and the review, so a question replaced since it was read is refused. */
export interface AnswerTarget {
  taskId: string;
  reviewId: string;
}

/** A plan as the person read it: its ask and the revision drawn, so a plan revised since is refused, not decided. */
export interface PlanTarget extends AnswerTarget {
  revisionHash: string;
}

/** What a person gives a question: one option, several (with their own words or not), or their words alone. */
export type AnswerGiven = { option: string } | { text: string } | { options: string[]; text?: string };

export interface InboxActions extends LaunchActions, FormActions, FixActions {
  /** Closes the notice on screen. */
  dismissNotice: () => void;
  selectTab: (tab: InboxTab) => void;
  follow: (target: { taskId: string; title: string }) => void;
  back: () => void;
  setDraft: (text: string) => void;
  send: (text: string) => void | Promise<void>;
  setAnswerDraft: (reviewId: string, text: string) => void;
  answer: (ask: AnswerTarget, what: AnswerGiven) => void | Promise<void>;
  /** Chooses or clears one option of a question that takes several. */
  togglePick: (reviewId: string, option: string) => void;
  approve: (plan: PlanTarget) => void | Promise<void>;
  /** Opens or closes the plan's "What should change?" field. */
  toggleChanges: (plan: PlanTarget) => void;
  setChangesDraft: (plan: PlanTarget, text: string) => void;
  requestChanges: (plan: PlanTarget, text: string) => void | Promise<void>;
  residentAction: (run: ResidentTarget, action: ResidentAction) => void | Promise<void>;
  /** Shows or hides the shortcut sheet. */
  toggleSheet: () => void;
}

/**
 * Whether the card rules for workflow fixes apply: only while the Headless mode flag is on, which is
 * when the daemon offers fixes at all. With it off the cards read exactly as they did before fixes.
 */
export const fixAware = (snapshot: Pick<InboxSnapshot, "shortcuts">): boolean => snapshot.shortcuts !== null;

const onePress = (snapshot: Pick<InboxSnapshot, "shortcuts">): boolean => snapshot.shortcuts?.onePress === true;

/** The bound chord of a screen's combination as a keycap, or null: the preview is off or the key is not the mod's. */
function screenKeycap(snapshot: Pick<InboxSnapshot, "shortcuts">, screen: keyof typeof SCREEN_COMMANDS): string | null {
  const chord = onePress(snapshot) ? snapshot.shortcuts!.chords.get(SCREEN_COMMANDS[screen]) : undefined;
  return chord ? keycap(chord) : null;
}

/** The pane's header: its two ways in, each with its combination, the one showing lit. */
function screenHeader(snapshot: InboxSnapshot): InboxNode[] {
  if (!onePress(snapshot)) return [];
  // An open conversation is Sessions, as `paneScreen` has it, whichever tab it was opened from.
  const inbox = snapshot.tab === "needs-you" && !snapshot.chat;
  const entry = (name: string, screen: "sessions" | "inbox", lit: boolean): PaneSpan[] => {
    const cap = screenKeycap(snapshot, screen);
    return [span(name, lit ? "strong" : "meta"), ...(cap ? [span(` ${cap}`, "meta")] : [])];
  };
  return [text([...entry("Sessions", "sessions", !inbox), span("  ·  ", "meta"), ...entry("Inbox", "inbox", inbox)])];
}

/** Cards a tab draws at most; the engine scrolls the pane body, so this only bounds the work. */
export const TAB_CARD_CAP = 40;

const text = (spans: PaneSpan[], right?: PaneSpan[]): PaneNode => ({ kind: "text", line: { spans, ...(right ? { right } : {}) } });
const button = (b: PaneButton): PaneNode => ({ kind: "button", button: b });
const rule = (width: number): PaneNode => text([span("─".repeat(Math.max(8, Math.min(width, 80))), "meta")]);

/** `full`: the pane has the whole window, where Claude Code delivers no one-press combination. */
export function inboxNodes(snapshot: InboxSnapshot, columns: number, actions: InboxActions, seat: { full?: boolean } = {}): InboxNode[] {
  if (snapshot.shortcuts?.sheet) return sheetNodes(snapshot.shortcuts, columns, actions);
  return snapshot.chat ? followNodes(snapshot, snapshot.chat, columns, actions, seat.full === true) : listNodes(snapshot, columns, actions);
}

/** Where a press of the Inbox combination puts the ring: the oldest waiting card, which only opens or is tabbed past. */
export function landingKey(sections: InboxSections | null, columns: number): string | null {
  const item = sections?.needsYou[0];
  return item ? needsYouCard(item, columns, 0, true).key : null;
}

const HEALTH_NOTICE: Readonly<Record<Exclude<Health, "live">, string>> = {
  connecting: "Connecting to Mission Control…",
  down: "Mission Control isn't running. Retrying…",
  unauthorized: "Mission Control refused this session's token.",
  off: "Headless mode is off in Mission Control, so there is nothing to show here.",
  outdated: `Mission Control needs a newer mod. Run \`${BUILD_COMMAND}\` in the matching checkout, then restart Claude Code with \`${LOAD_COMMAND}\`.`,
};

function healthNodes(snapshot: InboxSnapshot): InboxNode[] {
  return snapshot.health === "live" ? [] : [text([span(HEALTH_NOTICE[snapshot.health], snapshot.health === "connecting" ? "meta" : "waiting")])];
}

/**
 * The notice. Every notice here is a status notice (it reports an outcome that has already happened and draws no
 * control that still needs the person), so it is one plain button: a click anywhere on it closes it, and
 * its Dismiss label is the keyboard's way to the same close. Its words stay selectable text. The
 * rule is "no control drawn", decided here for every notice rather than opted into by each caller.
 */
function noticeNodes(snapshot: InboxSnapshot, actions: Pick<InboxActions, "dismissNotice">): PaneNode[] {
  const notice = snapshot.notice;
  if (!notice) return [];
  const role = notice.tone === "error" ? "blocked" : "ready";
  // With headless-mode off the pane keeps the plain line it always drew.
  if (!fixAware(snapshot)) return [text([span(notice.text, role)])];
  return [button({ key: "notice:dismiss", label: "Dismiss", group: "nav", plain: true, spans: [span(notice.text, role), span("  Dismiss", "meta")], press: () => actions.dismissNotice() })];
}

/** Whether the notice is about a card this tab draws, and so is drawn under that card instead of at the top. */
function noticeSitsUnder(snapshot: InboxSnapshot, taskId: string): boolean {
  const notice = snapshot.notice;
  if (!notice || notice.taskId !== taskId || snapshot.tab !== "needs-you") return false;
  return snapshot.sections?.needsYou.slice(0, TAB_CARD_CAP).some((item) => item.taskId === taskId) ?? false;
}

// ── The tabbed list ─────────────────────────────────────────────────────────

const TAB_LABEL: Readonly<Record<InboxTab, string>> = {
  sessions: "Running",
  backlog: "Backlog",
  "needs-you": "Needs you",
  residents: "Residents",
};

const TAB_EMPTY: Readonly<Record<InboxTab, string>> = {
  sessions: "No running sessions.",
  backlog: "Backlog is empty.",
  "needs-you": "Nothing needs you.",
  residents: "No residents running.",
};

/**
 * The tab row: each tab's name and count, the selected one bold, on hotkeys 1 to 4. A non-zero Needs
 * you count is drawn as a warning on every tab, so what waits on the person is seen from anywhere.
 */
function tabNodes(snapshot: InboxSnapshot, sections: InboxSections | null, actions: InboxActions): InboxNode[] {
  return INBOX_TABS.map((tab, i) => {
    const label = tab === "needs-you" && onePress(snapshot) ? "Inbox" : TAB_LABEL[tab];
    const selected = snapshot.tab === tab;
    const count = sections ? tabCount(sections, tab) : null;
    const countRole = tab === "needs-you" && count ? "waiting" : "meta";
    return button({
      key: `tab:${tab}`,
      label,
      group: "tab",
      plain: true,
      hotkey: String(i + 1),
      ...(selected ? { open: true as const } : {}),
      spans: [span(label, selected ? "strong" : "meta"), ...(count === null ? [] : [span(` ${count}`, countRole)])],
      press: () => actions.selectTab(tab),
    });
  });
}

function cardsFor(snapshot: InboxSnapshot, sections: InboxSections, columns: number): InboxCard[] {
  switch (snapshot.tab) {
    case "sessions":
      return sections.sessions.slice(0, TAB_CARD_CAP).map((item) => sessionCard(item, columns, fixAware(snapshot)));
    case "backlog":
      return sections.backlog.slice(0, TAB_CARD_CAP).map((item) => backlogCard(item, columns));
    case "needs-you":
      return sections.needsYou.slice(0, TAB_CARD_CAP).map((item) => needsYouCard(item, columns, snapshot.now, fixAware(snapshot)));
    case "residents":
      return sections.residents.slice(0, TAB_CARD_CAP).map((run) => residentCard(run, columns, snapshot.now));
  }
}

function listNodes(snapshot: InboxSnapshot, columns: number, actions: InboxActions): InboxNode[] {
  const sections = snapshot.sections;
  const underCard = snapshot.notice?.taskId !== undefined && noticeSitsUnder(snapshot, snapshot.notice.taskId);
  const out: InboxNode[] = [...screenHeader(snapshot), ...tabNodes(snapshot, sections, actions), rule(columns), ...healthNodes(snapshot), ...(underCard ? [] : noticeNodes(snapshot, actions))];
  if (!sections) return out;

  const cards = cardsFor(snapshot, sections, columns);
  const empty = snapshot.tab === "needs-you" && onePress(snapshot) ? "Nothing needs your answer" : TAB_EMPTY[snapshot.tab];
  if (cards.length === 0) out.push(text([span(empty, "meta")]));
  // A backlog task has no session, so its card is only read: there is no conversation to follow.
  for (const plain of cards) {
    const canFollow = snapshot.tab !== "backlog" && !isWorkflowItemId(plain.follow.taskId);
    const chord = canFollow ? slotChord(snapshot, sections, plain.follow.taskId) : null;
    const card = chord ? withKeycap(plain, keycap(chord), columns) : plain;
    const waiting = snapshot.tab === "needs-you" ? sections.needsYou.find((item) => item.taskId === card.follow.taskId) : undefined;
    const controls = waiting
      ? [
          ...answerNodes(snapshot, waiting, columns, actions),
          ...planNodes(snapshot, waiting, actions),
          ...formNodes(waiting, snapshot.forms?.get(waiting.pending?.reviewId ?? ""), columns, snapshot.answering === waiting.pending?.reviewId, actions),
          // A read the controller still holds from before Headless mode went off offers nothing to run.
          ...(fixAware(snapshot) ? fixNodes(waiting, snapshot.fixes ?? NO_FIX_PROGRESS, columns, actions) : []),
          ...(noticeSitsUnder(snapshot, waiting.taskId) ? noticeNodes(snapshot, actions) : []),
        ]
      : [];
    out.push({ kind: "card", card, press: canFollow ? () => actions.follow(card.follow) : null, ...(controls.length > 0 ? { controls } : {}) });
  }
  const more = tabCount(sections, snapshot.tab) - cards.length;
  if (more > 0) out.push(text([span(`… ${more} more in Mission Control`, "meta")]));
  // No link to the dashboard here: the banner already shows where Mission Control is.
  return out;
}

/** Options a question offers as buttons, at most, as v1's pane draws them. */
export const ANSWER_OPTION_CAP = 9;
/** With one-press shortcuts the Inbox answers everything the question dialog did, which reached ten. */
export const ONE_PRESS_OPTION_CAP = 10;

/**
 * Answering in place, under the question's card: one button per option, then a field for the
 * person's own words when the question takes text, as v1's Needs you opens an item. The buttons come
 * first, so the focus ring reaches them before the field. The tab row holds 1 to 4, so options are
 * reached by focus and Enter, not by digit. A question that offers neither is answered in Mission
 * Control. Plans are decided by `planNodes`; reviews draw no controls here.
 */
function answerNodes(snapshot: InboxSnapshot, item: HomeDispatchInboxItem, columns: number, actions: InboxActions): PaneNode[] {
  const wide = onePress(snapshot);
  if (!answerable(item, wide)) return [];
  const { pending } = item;
  const ask: AnswerTarget = { taskId: item.taskId, reviewId: pending.reviewId };
  const sending = snapshot.answering === pending.reviewId;
  const options = (pending.options ?? []).slice(0, wide ? ONE_PRESS_OPTION_CAP : ANSWER_OPTION_CAP);
  const several = wide && takesSeveral(pending);
  const picked = snapshot.picks?.get(pending.reviewId) ?? new Set<string>();
  /** The picks in the question's own order. */
  const chosen = options.filter((option) => picked.has(option));
  const label = (option: string): string => {
    const marker = wide && option === pending.recommended ? " (Recommended)" : "";
    return `${clip(plain(option), cardColumns(columns) - (several ? 8 : 4) - marker.length)}${marker}`;
  };
  const out: PaneNode[] = options.map((option, i) =>
    button({
      key: `${several ? "pick" : "answer"}:${item.taskId}:${i + 1}`,
      label: several ? `${picked.has(option) ? "[x]" : "[ ]"} ${label(option)}` : label(option),
      group: "action",
      ...(sending ? { dim: true } : {}),
      press: () => (several ? actions.togglePick(pending.reviewId, option) : actions.answer(ask, { option })),
    }),
  );
  if (several) {
    out.push(button({
      key: `answer-send:${item.taskId}`,
      label: chosen.length > 0 ? `Send ${chosen.length} picked` : "Send picks",
      group: "action",
      primary: true,
      ...(sending ? { dim: true } : {}),
      press: () => actions.answer(ask, { options: chosen }),
    }));
  }
  if (pending.allowsText) {
    out.push({
      kind: "input",
      input: {
        key: `answer-text:${item.taskId}`,
        placeholder: sending ? "Sending…" : options.length > 0 ? "Or write an answer" : "Write an answer",
        value: snapshot.answerDrafts.get(pending.reviewId) ?? "",
        submitLabel: "Send",
        onInput: (value) => actions.setAnswerDraft(pending.reviewId, value),
        onSubmit: (value) => actions.answer(ask, several ? { options: chosen, text: value } : { text: value }),
      },
    });
  } else if (options.length === 0) {
    out.push(text([span("Answer this one in Mission Control.", "meta")]));
  }
  return out;
}

/**
 * Deciding a plan in place, under its card, as v1's Needs you opens one: the revision the person is
 * reading, Approve for that revision, and Request changes, which opens a field for what should
 * change. Neither takes a hotkey: approval is reached by focus and confirmed with Enter, never by
 * one stray key, and a letter would be shared by every plan card at once.
 */
function planNodes(snapshot: InboxSnapshot, item: HomeDispatchInboxItem, actions: InboxActions): PaneNode[] {
  if (!approvable(item)) return [];
  const { pending } = item;
  const plan: PlanTarget = { taskId: item.taskId, reviewId: pending.reviewId, revisionHash: pending.revisionHash };
  const sending = snapshot.answering === pending.reviewId;
  const revision = shortRevision(pending.revisionHash);
  const out: PaneNode[] = [
    text([span(`Revision ${revision}`, "meta")]),
    button({
      key: `approve:${item.taskId}`,
      label: `Approve rev ${revision}`,
      group: "action",
      primary: true,
      ...(sending ? { dim: true } : {}),
      press: () => actions.approve(plan),
    }),
    button({
      key: `changes:${item.taskId}`,
      label: "Request changes",
      group: "action",
      ...(sending ? { dim: true } : {}),
      press: () => actions.toggleChanges(plan),
    }),
  ];
  const key = askKey(pending);
  if (snapshot.changing === key) {
    out.push({
      kind: "input",
      input: {
        key: `changes-text:${item.taskId}`,
        placeholder: sending ? "Sending…" : "What should change?",
        value: snapshot.changeDrafts.get(key) ?? "",
        submitLabel: "Send",
        onInput: (value) => actions.setChangesDraft(plan, value),
        onSubmit: (value) => actions.requestChanges(plan, value),
      },
    });
  }
  return out;
}

// ── One followed session ────────────────────────────────────────────────────

/** The resident the followed task is, while it is on the Residents tab (looping, and not waiting on the person). */
function followedResident(snapshot: InboxSnapshot, chat: ChatSnapshot): HomeDispatchResident | null {
  return snapshot.sections?.residents.find((run) => run.taskId === chat.taskId) ?? null;
}

/**
 * The card the followed session has in the list, as the conversation's header. A resident's task is
 * in the inbox too, so the resident is looked for first: its card is the one the person pressed.
 */
function headerCard(snapshot: InboxSnapshot, chat: ChatSnapshot, columns: number): InboxCard | null {
  const found = followedItem(snapshot.sections, chat.taskId);
  if (found?.needsYou) return needsYouCard(found.item, columns, snapshot.now, fixAware(snapshot));
  const resident = followedResident(snapshot, chat);
  if (resident) return residentCard(resident, columns, snapshot.now, "detail");
  return found ? sessionCard(found.item, columns, fixAware(snapshot)) : null;
}

const RESIDENT_ACTION_LABEL: Readonly<Record<ResidentAction, string>> = {
  "run-now": "Run now",
  pause: "Pause",
  resume: "Resume",
};

/**
 * A resident's actions under its detail card (whose first line is its status), only those its state
 * allows, as v1's Residents tab opens one. No hotkeys: the composer below takes letters, so an action
 * is reached by focus and Enter.
 */
function residentNodes(snapshot: InboxSnapshot, run: HomeDispatchResident, actions: InboxActions): PaneNode[] {
  const target: ResidentTarget = { runId: run.runId, name: run.name };
  const sending = snapshot.acting === run.runId;
  return residentActions(run).map((action) =>
    button({
      key: `act:${run.runId}:${action}`,
      label: RESIDENT_ACTION_LABEL[action],
      group: "action",
      ...(sending ? { dim: true } : {}),
      press: () => actions.residentAction(target, action),
    }),
  );
}

/** Said in a full-width conversation, where the combinations cannot reach the mod until Esc hands the keys back. */
function fullWidthNote(snapshot: InboxSnapshot, columns: number): InboxNode[] {
  const caps = (Object.keys(SCREEN_COMMANDS) as Array<keyof typeof SCREEN_COMMANDS>).flatMap((screen) => screenKeycap(snapshot, screen) ?? []);
  return caps.length === 0 ? [] : [text([span(clip(`Full width: press Esc before ${caps.join(" ")}`, columns), "meta")])];
}

function followNodes(snapshot: InboxSnapshot, chat: ChatSnapshot, columns: number, actions: InboxActions, full: boolean): InboxNode[] {
  const found = followedItem(snapshot.sections, chat.taskId);
  const out: InboxNode[] = [
    ...screenHeader(snapshot),
    button({ key: "nav:back", label: onePress(snapshot) ? "← Back to list" : "← Back to inbox", group: "nav", plain: true, press: () => actions.back() }),
    ...(full ? fullWidthNote(snapshot, columns) : []),
    ...healthNodes(snapshot),
  ];

  const card = headerCard(snapshot, chat, columns);
  out.push(card ? { kind: "card", card, press: null } : text([span(clip(plain(chat.title), columns), "strong")]));
  const resident = found?.needsYou ? null : followedResident(snapshot, chat);
  if (resident) out.push(...residentNodes(snapshot, resident, actions));

  // Waiting on the person: say so and send them to the attention inbox. The decision itself is never
  // made here; decision controls stay out of a conversation window.
  if (found?.needsYou) {
    out.push(text([span("▲ Waiting on you: ", "waiting"), waitingOn(found.item)]));
    // A form the pane walks is answered under its card in Needs you, never in the conversation window.
    if (formOf(found.item)) out.push(text([span(`Answer it under ${onePress(snapshot) ? "Inbox" : "Needs you"}.`, "meta")]));
    else if (snapshot.dashboardUrl) out.push({ kind: "link", href: snapshot.dashboardUrl, label: "Answer in Mission Control ↗" });
  }

  // The conversation, latest turns last.
  const agent = found ? AGENT_IDENTITY[found.item.agent].label : "Agent";
  const blocks = transcriptBlocks(chat.messages);
  if (chat.canMessage === null && blocks.length === 0 && !chat.error) out.push(text([span("Reading the conversation…", "meta")]));
  if (chat.canMessage !== null && blocks.length === 0 && !chat.error) out.push(text([span("No messages yet.", "meta")]));
  for (const block of blocks) {
    if (block.kind !== "launch") out.push({ kind: "block", block, agent });
    // The card is drawn once its contents are being read: before that there is nothing to say.
    else if (chat.launch) out.push({ kind: "launch", card: launchCard(chat.taskId, chat.launch, columns, actions) });
  }

  // The live edge: what the agent is doing now, under its latest turn and above the composer.
  const activity = followedActivity({ live: chat.live, ended: chat.ended, messages: chat.messages, resident, needsYou: found?.needsYou === true });
  if (activity) out.push({ kind: "activity", spans: activityLine(activity, columns), working: activityTurns(activity) });

  if (chat.error) out.push(text([span(chat.error, "blocked")]));
  out.push(...noticeNodes(snapshot, actions));
  out.push(...composerNodes(chat, actions));
  return out;
}

/** The key of a followed conversation's composer, where a shortcut's jump puts the keyboard (`inbox-pane.ts`). */
export function composerKey(taskId: string): string {
  return `compose:${taskId}`;
}

function composerNodes(chat: ChatSnapshot, actions: InboxActions): InboxNode[] {
  if (chat.ended) return [text([span("This session has ended. Its conversation stays readable here.", "meta")])];
  if (chat.canMessage === false) return [text([span("This session can't take messages from here.", "meta")])];
  if (chat.canMessage === null) return [];
  return [
    {
      kind: "composer",
      input: {
        key: composerKey(chat.taskId),
        placeholder: chat.sending ? "Sending…" : `Message ${clip(plain(chat.title), 30)}`,
        value: chat.draft,
        submitLabel: "Send",
        onInput: (value) => actions.setDraft(value),
        onSubmit: (value) => actions.send(value),
      },
    },
  ];
}

// ── Keyboard shortcuts ──────────────────────────────────────────────────────

/**
 * The chord that opens the card for `taskId`, as the person bound it, or null: the flag is off, the
 * card is past the ninth, or its slot's command is bound nowhere. A session's number is looked up
 * first, so a session that needs you shows the same keycap on Needs you as it did on Running.
 */
export function slotChord(snapshot: Pick<InboxSnapshot, "shortcuts">, sections: InboxSections, taskId: string): string | null {
  if (!snapshot.shortcuts) return null;
  const session = sections.numbered.sessions.findIndex((item) => item.taskId === taskId);
  const resident = session === -1 ? sections.numbered.residents.findIndex((run) => run.taskId === taskId) : -1;
  const slot = session !== -1 ? { kind: "session" as const, n: session + 1 } : resident !== -1 ? { kind: "resident" as const, n: resident + 1 } : null;
  if (!slot) return null;
  return snapshot.shortcuts.chords.get(slotCommand(slot.kind, slot.n)) ?? null;
}

/** The sheet's rows: one per shortcut, with the nine session slots and the nine resident slots as one row each. */
type SheetRow = { label: string; shortcuts: HeadlessShortcut[] };

function sheetRows(wide: boolean): SheetRow[] {
  const rows: SheetRow[] = [];
  for (const shortcut of shortcutsFor(wide)) {
    const kind = shortcut.target.kind;
    if (kind === "session" || kind === "resident") {
      const label = kind === "session" ? "Open running session 1 to 9" : "Open resident chat 1 to 9";
      const row = rows.find((candidate) => candidate.label === label);
      if (row) row.shortcuts.push(shortcut);
      else rows.push({ label, shortcuts: [shortcut] });
    } else rows.push({ label: shortcut.description, shortcuts: [shortcut] });
  }
  return rows;
}

/** A row's chords as bound: one chord, or the first and last of a run of slots; null when none is bound. */
function rowChord(row: SheetRow, chords: ReadonlyMap<string, string>): string | null {
  const bound = row.shortcuts.flatMap((shortcut) => {
    const chord = chords.get(shortcut.command);
    return chord ? [keycap(chord)] : [];
  });
  if (bound.length === 0) return null;
  if (row.shortcuts.length === 1) return bound[0]!;
  return bound.length === row.shortcuts.length ? `${bound[0]} … ${bound[bound.length - 1]}` : `${bound[0]} … (${bound.length} of ${row.shortcuts.length})`;
}

/**
 * The shortcut sheet (`ctrl+x /`): every shortcut with the chord the person bound it to, read from
 * their keybindings file, so a rebinding shows as they made it. A shortcut bound nowhere says so, and
 * the sheet names `mctl setup`, which binds it.
 */
export function sheetNodes(shortcuts: ShortcutsSnapshot, columns: number, actions: Pick<InboxActions, "toggleSheet">): InboxNode[] {
  const wide = shortcuts.onePress === true;
  const rows = sheetRows(wide).map((row) => ({ row, chord: rowChord(row, shortcuts.chords) }));
  const width = Math.max(...rows.map(({ chord }) => (chord ?? "not bound").length));
  const out: InboxNode[] = [
    button({ key: "nav:sheet-back", label: wide ? "← Back to list" : "← Back to inbox", group: "nav", plain: true, press: () => actions.toggleSheet() }),
    text([span("Keyboard shortcuts", "strong")]),
    rule(columns),
  ];
  for (const { row, chord } of rows) {
    out.push(text([span((chord ?? "not bound").padEnd(width + 2), chord ? "strong" : "meta"), span(clip(row.label, Math.max(8, columns - width - 2)), chord ? "plain" : "meta")]));
  }
  if (rows.some(({ chord }) => chord === null)) out.push(text([span(`Run \`${SETUP_COMMAND}\` to bind the missing ones.`, "waiting")]));
  out.push(text([span(wide ? "Esc goes back one level, and closes the pane from the list. What you typed is kept." : "Esc returns to your prompt. A session you open keeps its chat here.", "meta")]));
  // Claude Code runs no chord while a text field holds the keyboard, and a jump lands in one.
  out.push(text([span(wide ? "While you type here, press Shift+Tab before a ⌃x chord. In a full-width conversation, press Esc before any shortcut." : "While you type a message, press Esc or Shift+Tab before a shortcut.", "meta")]));
  return out;
}
