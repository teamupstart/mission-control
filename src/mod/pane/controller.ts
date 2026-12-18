import type {
  HomeDispatchAnswerRequest,
  HomeDispatchInbox,
  HomeDispatchInboxItem,
  HomeDispatchResident,
  HomeDispatchTranscript,
} from "@shared/home-dispatch.ts";
import { needsYouItems } from "../attention.ts";
import { groupedOrder } from "./groups.ts";
import { fetchResidents, fetchTranscript, postAnswer, postResidentAction, postSend, type DaemonResult } from "../client.ts";
import type { CoreHost, ModPaneTab } from "../host.ts";
import { plain } from "./text.ts";

/**
 * The pane's session state and its writes (spec 7.22, 7.8, 7.23, 7.24): which tab, which Needs you
 * row is focused (and so open), what the person has typed, and the receipt of what they sent.
 * Plain object over the host, so the fake host drives it. Views read it through `view()` and
 * never mutate it.
 *
 * Needs you answers in place: the focused row is the open one, so there is no list/item split and
 * nothing to go "back" from. Chat is the one other view, and it always has a visible Back.
 *
 * Writes: `POST /dispatch/answers` (`answer`, `approve_plan`, `request_changes`), and
 * `POST /dispatch/tasks/{id}/send` and the resident actions.
 * Review decisions are never sent from here.
 */

/** How often an open chat reads its transcript, in ms (spec 7.23). */
export const CHAT_POLL_MS = 1500;

export interface PaneControllerDeps {
  host: Pick<CoreHost, "fetch"> & { paneState: Pick<CoreHost["paneState"], "set"> } & Partial<Pick<CoreHost, "clockEvery">>;
  sessionId: string;
  cwd: string;
  /** The repository the session registered under, for the residents read. */
  repoRoot?: () => string | null;
  getInbox: () => HomeDispatchInbox | null;
  /** Polls the inbox now (the core's tick), so a settled item leaves without waiting five seconds. */
  refresh: () => Promise<void>;
  redraw: () => void;
  /** Moves the engine's focus ring onto a drawn element by key (`$.ui.focus`). Best effort. */
  moveFocus?: (key: string) => void;
  /**
   * Asks the engine to treat Esc as a close of the pane (`closeOnEscape`) only while a chat is open, so
   * the `ui.close` hook can turn that Esc into a return to the list. Everywhere else Esc only hands the
   * keyboard back and the pane stays. Best effort: if the engine refuses, Back still works.
   */
  escapeCloses?: (on: boolean) => void;
}

export interface PaneNotice {
  tone: "ok" | "error";
  text: string;
}

/** The focused item, named by task and by the ask, so a replaced question is noticed. */
export interface PaneSelection {
  taskId: string;
  reviewId: string | null;
  /** The plan revision the person is reading, so a revised plan is not answered with feedback written for the old one. */
  revisionHash: string | null;
}

export type TabLoad = "loading" | "ok" | "off" | "unavailable";

export interface ChatState {
  taskId: string;
  /** The ask the chat was opened from, pinned on top while the chat is open. */
  pinned: { question: string; options: string[]; name: string } | null;
  messages: HomeDispatchTranscript["messages"];
  next: number;
  load: TabLoad;
  canMessage: boolean;
  /** Why a send or a read failed, in words the person can act on. */
  problem: string | null;
}

export interface PaneUiState {
  tab: ModPaneTab;
  /** The focused Needs you item; `null` means the first one. */
  selected: PaneSelection | null;
  draft: string;
  changing: boolean;
  notice: PaneNotice | null;
  busy: boolean;
  chat: ChatState | null;
  residents: { load: TabLoad; list: HomeDispatchResident[] };
  /** The focused Residents row. */
  residentRun: string | null;
}

/** What an approval was drawn with: the item, the ask and the revision the person read. */
export interface ShownApproval {
  taskId: string;
  reviewId: string;
  revisionHash: string;
}

export interface ShownAsk {
  taskId: string;
  reviewId: string;
}

/** The engine key of a task's row, which the focus ring and `moveFocus` name. */
export const rowKey = (taskId: string): string => `row:${taskId}`;
export const residentKey = (runId: string): string => `resident:${runId}`;

export interface PaneController {
  readonly host: PaneControllerDeps["host"];
  view: () => Readonly<PaneUiState>;
  inbox: () => HomeDispatchInbox | null;
  /** The short name of the repository this session registered under (its last path segment), or null. */
  sessionRepoName: () => string | null;
  /** What needs the person, minus what they have just answered and the daemon has yet to drop. */
  needsYou: () => HomeDispatchInboxItem[];
  /** The Needs you item that is open: the focused one, else the first. */
  focused: () => HomeDispatchInboxItem | undefined;
  /** Reconciles the focused item with the latest inbox. Called before each draw. */
  sync: () => void;
  selectTab: (tab: ModPaneTab, options?: { persist?: boolean }) => void;
  /** Focuses (opens in place) a Needs you item. */
  select: (taskId: string) => void;
  /** The engine's focus ring moved onto a drawn element: the row it belongs to opens. */
  focusKey: (key: string) => void;
  /** Records the drawn view so a focus on one of its buttons can be traced to its row. */
  drawn: (owners: ReadonlyMap<string, string>) => void;
  setDraft: (text: string) => void;
  toggleChanges: () => void;
  answer: (item: ShownAsk, answer: { option: string } | { text: string }) => Promise<void>;
  approve: (shown: ShownApproval) => Promise<void>;
  requestChanges: (shown: ShownApproval, text: string) => Promise<void>;
  /** Chat (extras): opens the worker's conversation; `leaveChat` returns to the list and keeps the draft. */
  openChat: (taskId: string) => void;
  leaveChat: (options?: { paneClosing?: boolean }) => void;
  /** Whether an Esc-close should be refused and turned into a return to the list. */
  chatOpen: () => boolean;
  sendChat: (text: string) => Promise<void>;
  /** Residents (extras). */
  focusResident: (runId: string) => void;
  residentAction: (run: HomeDispatchResident, action: "run-now" | "pause" | "resume") => Promise<void>;
  /** The core's poll calls this each tick: refreshes the tab that needs more than the inbox. */
  tick: () => Promise<void>;
  /** Stops timers; the session ended. */
  dispose: () => void;
}

const short = (hash: string): string => plain(hash).slice(0, 8);

/** A message the daemon wrote about a task, without the task's id: the person is told "this worker", never an id. */
function withoutIds(text: string, ids: readonly string[]): string {
  return ids.reduce((out, id) => (id ? out.split(id).join("this worker") : out), plain(text));
}

/** A daemon reason as a sentence of its own: capitalised and ending in a full stop, as the line after it is. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  const capitalised = `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

/**
 * What a refused write tells the person, in words they can act on. A daemon message has every
 * known task id taken out. Shared with the v2 mod's inbox, so both panes word a refusal alike.
 */
export function refusalText(result: Exclude<DaemonResult<unknown>, { kind: "ok" }>, ids: readonly string[]): string {
  switch (result.kind) {
    case "error": {
      const reason = result.message ? asSentence(withoutIds(result.message, ids)) : `Mission Control refused it (status ${result.status}).`;
      return `${reason} Nothing was sent.`;
    }
    case "down":
      return "Mission Control is not running, so nothing was sent.";
    case "unauthorized":
      return "Mission Control refused this session's token. Run `mctl doctor`. Nothing was sent.";
    case "off":
      return "Mission Control's headless mode is off, so nothing was sent.";
  }
}

export function createPaneController(deps: PaneControllerDeps): PaneController {
  const ui: PaneUiState = {
    tab: "needs-you",
    selected: null,
    draft: "",
    changing: false,
    notice: null,
    busy: false,
    chat: null,
    residents: { load: "loading", list: [] },
    residentRun: null,
  };
  /** Asks answered and sent; hidden until the daemon stops listing them. */
  const answered = new Set<string>();
  /** One ask at one revision: a revised plan under an answered review is a new ask and shows again. */
  const askKey = (reviewId: string, revisionHash: string | undefined | null): string => [reviewId, revisionHash ?? ""].join("@");
  let owners: ReadonlyMap<string, string> = new Map();
  /** What was typed in each worker's chat, kept so leaving the chat (or a refused Esc) never loses it. */
  const chatDrafts = new Map<string, string>();
  let stopChatClock: (() => void) | null = null;
  const reading = new WeakSet<ChatState>();
  /** Workers a chat message is on its way to, so one is not sent twice. */
  const sendingTo = new Map<string, string>();
  let residentsRead = 0;

  const needsYou = (): HomeDispatchInboxItem[] => {
    const inbox = deps.getInbox();
    if (!inbox) return [];
    // This repository's items first, then the rest, each keeping the daemon's order: the order the pane draws,
    // so the default focus, the arrow keys and "the next item after an answer" all walk one list.
    return groupedOrder(needsYouItems(inbox).filter((item) => !(item.pending && answered.has(askKey(item.pending.reviewId, item.pending.revisionHash)))));
  };

  const clearEntry = (): void => {
    ui.draft = "";
    ui.changing = false;
  };

  const notify = (tone: PaneNotice["tone"], text: string): void => {
    ui.notice = { tone, text };
    deps.redraw();
  };

  const selectionOf = (item: HomeDispatchInboxItem): PaneSelection => ({
    taskId: item.taskId,
    reviewId: item.pending?.reviewId ?? null,
    revisionHash: item.pending?.revisionHash ?? null,
  });

  const find = (taskId: string): HomeDispatchInboxItem | undefined => needsYou().find((i) => i.taskId === taskId);

  const focused = (): HomeDispatchInboxItem | undefined => {
    const items = needsYou();
    return (ui.selected && items.find((i) => i.taskId === ui.selected?.taskId)) || items[0];
  };

  const nameOf = (taskId: string): string => {
    const item = deps.getInbox()?.items.find((i) => i.taskId === taskId);
    return plain(item?.title ?? "this task");
  };

  const settled = async (item: ShownAsk, revisionHash: string | null, title: string, sent: string): Promise<void> => {
    const before = needsYou();
    const index = before.findIndex((i) => i.taskId === item.taskId);
    answered.add(askKey(item.reviewId, revisionHash));
    // Focus moves to the next item (the one that took its place, else the last), so answering a
    // queue is one key per item and the person never has to go and find the next one.
    const after = needsYou();
    const next = after[Math.min(Math.max(index, 0), after.length - 1)];
    ui.selected = next ? selectionOf(next) : null;
    clearEntry();
    ui.notice = { tone: "ok", text: `Sent to "${title}": ${plain(sent)}` };
    deps.redraw();
    if (next) deps.moveFocus?.(rowKey(next.taskId));
    await deps.refresh().catch(() => {});
    deps.redraw();
  };

  /** Every task id the pane knows of, so none can reach the screen inside a daemon message. */
  const knownIds = (): string[] => [...(deps.getInbox()?.items.map((i) => i.taskId) ?? []), ...(ui.chat ? [ui.chat.taskId] : [])];

  const refusal = async (result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): Promise<void> => {
    notify("error", refusalText(result, knownIds()));
    // A plan or question that moved on is read again, so the new one is what shows.
    if (result.kind === "error" && (result.status === 409 || result.status === 404)) await deps.refresh().catch(() => {});
  };

  /** The revision is the one the person acted on, taken before the call, so a poll mid-flight cannot change what is hidden. */
  const send = async (item: ShownAsk, request: HomeDispatchAnswerRequest, revisionHash: string | null): Promise<void> => {
    if (ui.busy) return;
    ui.busy = true;
    try {
      const result = await postAnswer(deps.host, request);
      if (result.kind === "ok") await settled(item, revisionHash, nameOf(item.taskId), result.value.sent);
      else await refusal(result);
    } finally {
      ui.busy = false;
      deps.redraw();
    }
  };

  /** True (and the person told, nothing sent) when the plan on offer is not the one that was shown. */
  const refuseIfStale = (shown: ShownApproval, then: string): boolean => {
    const live = find(shown.taskId)?.pending;
    if (live && live.reviewId === shown.reviewId && live.revisionHash === shown.revisionHash) return false;
    const now = live?.revisionHash ? ` Revision ${short(live.revisionHash)} is now shown.` : "";
    // The new revision is the one on offer now; feedback written for the old one is dropped.
    const liveItem = find(shown.taskId);
    if (liveItem && ui.selected?.taskId === shown.taskId) ui.selected = selectionOf(liveItem);
    clearEntry();
    ui.notice = { tone: "error", text: `The plan changed since you read it.${now} Review it, then ${then}. Nothing was sent.` };
    deps.redraw();
    return true;
  };

  const caller = { sessionId: deps.sessionId, cwd: deps.cwd } as const;

  /* ------------------------------------------------------------------ chat (7.23) */

  const stopChat = (): void => {
    stopChatClock?.();
    stopChatClock = null;
  };

  const readChat = async (): Promise<void> => {
    const chat = ui.chat;
    // One read in flight per chat: a slow read for a chat the person has left cannot hold up the one they opened.
    if (!chat || reading.has(chat)) return;
    reading.add(chat);
    try {
      const result = await fetchTranscript(deps.host, { taskId: chat.taskId, sessionId: deps.sessionId, since: chat.next });
      // The person may have left (or opened another chat) while this was in flight.
      if (ui.chat !== chat) return;
      if (result.kind === "ok") {
        chat.load = "ok";
        chat.problem = null;
        chat.canMessage = result.value.canMessage;
        // The daemon returns a turn again when it landed during the read that produced the offset (never lost,
        // sometimes repeated), so a turn already shown is not shown twice.
        const shown = new Set(chat.messages.map((m) => m.id));
        const fresh = result.value.messages.filter((m) => !shown.has(m.id));
        if (fresh.length > 0) chat.messages = [...chat.messages, ...fresh].slice(-200);
        chat.next = result.value.next;
      } else if (result.kind === "off" || (result.kind === "error" && (result.status === 404 || result.status === 501))) {
        chat.load = "off";
        chat.problem = "Chat is not available from this Mission Control yet.";
      } else if (result.kind === "error") {
        chat.load = chat.load === "ok" ? "ok" : "unavailable";
        chat.problem = result.message ? withoutIds(result.message, knownIds()) : `Mission Control refused it (status ${result.status}).`;
      } else {
        chat.load = chat.load === "ok" ? "ok" : "unavailable";
        chat.problem = "Mission Control is not answering.";
      }
      deps.redraw();
    } finally {
      reading.delete(chat);
    }
  };

  const leaveChat = (options?: { paneClosing?: boolean }): void => {
    const chat = ui.chat;
    if (!chat) return;
    // The draft is kept per worker, so an Esc that fails, or a Back pressed by mistake, loses nothing.
    chatDrafts.set(chat.taskId, ui.draft);
    stopChat();
    ui.chat = null;
    ui.draft = "";
    if (options?.paneClosing) return;
    deps.escapeCloses?.(false);
    deps.redraw();
    deps.moveFocus?.(rowKey(chat.taskId));
  };

  const disposeAll = (): void => {
    stopChat();
  };

  return {
    host: deps.host,
    view: () => ui,
    inbox: deps.getInbox,
    sessionRepoName: () => {
      const root = deps.repoRoot?.();
      if (!root) return null;
      const name = root.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      return name || root;
    },
    needsYou,
    focused,
    sync: () => {
      const items = needsYou();
      if (!ui.selected) {
        // The first item is open by default, so a change under it is noticed like any other.
        const first = items[0];
        if (first) ui.selected = selectionOf(first);
        return;
      }
      const current = items.find((i) => i.taskId === ui.selected?.taskId);
      if (!current) {
        // The focused item left (answered elsewhere, or withdrawn): the first one is open now.
        ui.selected = null;
        if (!ui.chat) clearEntry();
        return;
      }
      if (ui.chat) return;
      if (
        (current.pending?.reviewId ?? null) !== ui.selected.reviewId ||
        (current.pending?.revisionHash ?? null) !== ui.selected.revisionHash
      ) {
        // The ask, or the plan revision under it, changed under the person: what they typed was
        // for another one, and the field is closed so they read the new one first.
        ui.selected = selectionOf(current);
        clearEntry();
        ui.notice = { tone: "error", text: "This ask changed while it was open. Read it again before answering." };
      }
    },
    selectTab: (tab, options) => {
      if (ui.tab === tab) return;
      if (ui.chat) leaveChat();
      ui.tab = tab;
      if (options?.persist !== false) void deps.host.paneState.set("paneTab", tab).catch(() => {});
      deps.redraw();
      if (tab === "residents") void loadResidents();
    },
    select: (taskId) => {
      const item = find(taskId);
      if (!item || ui.selected?.taskId === taskId) return;
      ui.selected = selectionOf(item);
      clearEntry();
      deps.redraw();
    },
    focusKey: (key) => {
      const owner = owners.get(key);
      if (!owner) return;
      if (ui.tab === "residents") return void focusResident(owner);
      if (ui.tab !== "needs-you" || ui.chat) return;
      if (ui.selected?.taskId === owner) return;
      const item = find(owner);
      if (!item) return;
      ui.selected = selectionOf(item);
      clearEntry();
      deps.redraw();
    },
    drawn: (map) => {
      owners = map;
    },
    setDraft: (text) => {
      ui.draft = text;
    },
    toggleChanges: () => {
      ui.changing = !ui.changing;
      deps.redraw();
    },
    answer: async (item, what) => {
      if ("text" in what && what.text.trim() === "") return notify("error", "Write an answer first.");
      const revisionHash = find(item.taskId)?.pending?.revisionHash ?? null;
      await send(item, { action: "answer", ...caller, ...item, ...("option" in what ? { option: what.option } : { text: what.text }) }, revisionHash);
    },
    approve: async (shown) => {
      if (refuseIfStale(shown, "approve")) return;
      await send(shown, { action: "approve_plan", ...caller, taskId: shown.taskId, reviewId: shown.reviewId, revisionHash: shown.revisionHash }, shown.revisionHash);
    },
    requestChanges: async (shown, text) => {
      // Feedback is for the revision the person read: a plan revised since is refused, not sent.
      if (refuseIfStale(shown, "send changes")) return;
      if (text.trim() === "") return notify("error", "Say what should change first.");
      await send(shown, { action: "request_changes", ...caller, taskId: shown.taskId, reviewId: shown.reviewId, text }, shown.revisionHash);
    },
    openChat: (taskId) => {
      const item = deps.getInbox()?.items.find((i) => i.taskId === taskId);
      if (!item) return;
      stopChat();
      const pending = item.pending;
      ui.chat = {
        taskId,
        pinned: pending?.question ? { question: pending.question, options: pending.options ?? [], name: plain(item.title) } : null,
        messages: [],
        next: 0,
        load: "loading",
        canMessage: item.canMessage,
        problem: null,
      };
      ui.draft = chatDrafts.get(taskId) ?? "";
      deps.escapeCloses?.(true);
      deps.redraw();
      void readChat();
      stopChatClock = deps.host.clockEvery?.(CHAT_POLL_MS, readChat) ?? null;
    },
    leaveChat,
    chatOpen: () => ui.chat !== null,
    sendChat: async (text) => {
      const chat = ui.chat;
      if (!chat) return;
      // A message of nothing but whitespace is not a message; anything else goes as typed, unchanged.
      if (text.trim() === "") return notify("error", "Write a message first.");
      // Duplicate-send protection belongs to the worker being messaged: a send still in flight to one worker
      // never swallows the person's message to another.
      const pending = sendingTo.get(chat.taskId);
      // The same words pressed twice are one message. Different words while the first is still on its way are
      // not dropped silently: the person is told, and what they typed stays in the field to send again.
      if (pending !== undefined) {
        if (pending === text) return;
        return notify("error", "The last message to this worker is still being sent. Send this one again in a moment.");
      }
      sendingTo.set(chat.taskId, text);
      try {
        const result = await postSend(deps.host, chat.taskId, { sessionId: deps.sessionId, text });
        if (result.kind === "ok") {
          // The person may have left this chat and started another while the send was in flight: what is
          // cleared is only what was sent, from the chat that sent it, and only while it is still what they have typed.
          if (ui.chat === chat) {
            if (ui.draft === text) ui.draft = "";
          } else if (chatDrafts.get(chat.taskId) === text) chatDrafts.delete(chat.taskId);
          ui.notice = { tone: "ok", text: `Sent to "${nameOf(chat.taskId)}".` };
          deps.redraw();
          if (ui.chat === chat) await readChat();
        } else if (result.kind === "error" && (result.status === 404 || result.status === 501)) {
          // The draft stays in the field: nothing was sent and nothing is lost.
          notify("error", "Chat is not available from this Mission Control yet. Nothing was sent.");
        } else await refusal(result);
      } finally {
        sendingTo.delete(chat.taskId);
        deps.redraw();
      }
    },
    focusResident: (runId) => focusResident(runId),
    residentAction: async (run, action) => {
      if (ui.busy) return;
      ui.busy = true;
      try {
        const result = await postResidentAction(deps.host, run.runId, action, caller);
        if (result.kind === "ok") {
          ui.notice = { tone: "ok", text: `${plain(run.name)}: ${action === "run-now" ? "run requested" : action === "pause" ? "paused" : "resumed"}.` };
          deps.redraw();
          await loadResidents();
        } else await refusal(result);
      } finally {
        ui.busy = false;
        deps.redraw();
      }
    },
    tick: async () => {
      if (ui.tab === "residents") await loadResidents();
    },
    dispose: disposeAll,
  };

  function focusResident(runId: string): void {
    if (ui.residentRun === runId) return;
    ui.residentRun = runId;
    deps.redraw();
  }

  /** The newest residents read wins: an older answer that arrives after a newer one is dropped. */
  async function loadResidents(): Promise<void> {
    const mine = ++residentsRead;
    const result = await fetchResidents(deps.host, { repoRoot: deps.repoRoot?.() ?? null, sessionId: deps.sessionId });
    if (mine !== residentsRead) return;
    if (result.kind === "ok") ui.residents = { load: "ok", list: result.value.residents };
    else if (result.kind === "off" || (result.kind === "error" && (result.status === 404 || result.status === 501))) ui.residents = { load: "off", list: [] };
    else ui.residents = { load: ui.residents.load === "ok" ? "ok" : "unavailable", list: ui.residents.list };
    deps.redraw();
  }
}
