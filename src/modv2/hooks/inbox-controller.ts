import type {
  HomeDispatchInbox,
  HomeDispatchResidents,
  HomeDispatchTranscript,
  HomeSessionRegistrationAnswer,
} from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { groupInbox, type InboxSections, type InboxTab } from "./inbox-model.ts";
import type { ChatSnapshot, Health, InboxSnapshot } from "./inbox-view.ts";

/**
 * The inbox pane's one stateful piece: it polls the daemon while the pane is shown, follows one
 * session's conversation, and sends the person's messages. Everything it does to the outside world
 * is injected, so a test drives it with fakes and a fake clock; `inbox-pane.ts` wires these to `$`.
 *
 * Its state is held here, not in `$.state`: a hot reload starts it over, and the next poll (within
 * seconds) fetches it all again. Nothing the person typed is lost to a reload that matters more than
 * that: a draft is the one exception, and a reload is a developer's act, not an operator's.
 */
export interface InboxControllerDeps {
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  inbox: () => Promise<DaemonResult<HomeDispatchInbox>>;
  residents: () => Promise<DaemonResult<HomeDispatchResidents>>;
  transcript: (taskId: string, since: number) => Promise<DaemonResult<HomeDispatchTranscript>>;
  send: (taskId: string, text: string) => Promise<DaemonResult<{ ok: true; at: number }>>;
  after: (ms: number, fn: () => void) => { cancel: () => void };
  /** The engine's clock, read once per list read so "waited 12m" is measured from what was read. */
  now: () => Promise<number>;
  /** Asks the engine to draw the pane again. */
  redraw: () => void;
  log: (line: string) => void;
}

export const POLL = {
  /** The list: every open Claude Code session polls on its own, so this is multiplied by terminals. */
  listMs: 5_000,
  /** The followed conversation, as v1's chat view reads it. */
  chatMs: 1_500,
  backoffCapMs: 60_000,
} as const;

/** The followed conversation keeps at most this many messages, as v1's chat view does. */
export const MESSAGE_CAP = 200;

export interface InboxController {
  snapshot: () => InboxSnapshot;
  /** Polls only while the pane is shown; hiding it stops every timer. */
  setShown: (shown: boolean) => void;
  selectTab: (tab: InboxTab) => void;
  follow: (target: { taskId: string; title: string }) => void;
  back: () => void;
  following: () => boolean;
  setDraft: (text: string) => void;
  send: (text: string) => Promise<void>;
  stop: () => void;
}

type Failure = Exclude<DaemonResult<unknown>, { kind: "ok" }>;

function healthOf(failure: Failure): Health {
  switch (failure.kind) {
    case "down":
    case "error":
      return "down";
    case "unauthorized":
      return "unauthorized";
    case "off":
      return "off";
  }
}

export function createInboxController(deps: InboxControllerDeps): InboxController {
  let health: Health = "connecting";
  let sections: InboxSections | null = null;
  let dashboardUrl: string | null = null;
  let notice: InboxSnapshot["notice"] = null;
  let readAt = 0;
  /** Sessions first: the tab a person opens the pane for. */
  let tab: InboxTab = "sessions";
  let registered = false;
  let failures = 0;
  let shown = false;
  let stopped = false;

  let chat: (ChatSnapshot & { next: number; seen: Set<string> }) | null = null;
  /** Drafts per followed task, so Back or a switch loses nothing the person typed. */
  const drafts = new Map<string, string>();

  const listLoop = loop(deps, () => listDelay(), readList);
  const chatLoop = loop(deps, () => POLL.chatMs, readChat);

  function listDelay(): number {
    if (failures === 0) return POLL.listMs;
    return Math.min(POLL.listMs * 2 ** (failures - 1), POLL.backoffCapMs);
  }

  async function readList(): Promise<void> {
    if (!registered) {
      const answer = await deps.register();
      if (answer.kind !== "ok") return failed(answer);
      registered = true;
      dashboardUrl = answer.value.dashboardUrl;
    }
    const [inbox, residents, at] = await Promise.all([deps.inbox(), deps.residents(), deps.now()]);
    if (inbox.kind !== "ok") return failed(inbox);
    // A daemon without the residents route still has an inbox worth showing.
    const runs = residents.kind === "ok" ? residents.value.residents : [];
    if (residents.kind !== "ok") deps.log(`mission-controller inbox: residents unavailable (${residents.kind})`);
    failures = 0;
    health = "live";
    readAt = at;
    sections = groupInbox(inbox.value, runs);
    deps.redraw();
  }

  function failed(failure: Failure): void {
    // Any answer other than ok may mean the daemon restarted and forgot this session.
    registered = false;
    failures += 1;
    health = healthOf(failure);
    if (failure.kind === "error") deps.log(`mission-controller inbox: the daemon answered ${failure.status}${failure.message ? `: ${failure.message}` : ""}`);
    deps.redraw();
  }

  async function readChat(): Promise<void> {
    const current = chat;
    if (!current || current.ended) return;
    const reply = await deps.transcript(current.taskId, current.next);
    // The person may have gone back, or followed another session, while the read was in flight.
    if (chat !== current) return;
    if (reply.kind !== "ok") {
      if (reply.kind === "error" && reply.status === 409) {
        current.ended = true;
        chatLoop.stop();
      } else if (reply.kind === "error" && reply.status === 404) {
        current.error = "Mission Control has no conversation for this item.";
        current.ended = true;
        chatLoop.stop();
      } else current.error = "Couldn't read the conversation. Retrying…";
      deps.redraw();
      return;
    }
    const fresh = reply.value.messages.filter((message) => !current.seen.has(message.id));
    for (const message of fresh) current.seen.add(message.id);
    // `next` is read before the transcript, so a turn written during the read comes again: de-duplicated above.
    current.next = reply.value.next;
    current.canMessage = reply.value.canMessage;
    current.error = null;
    if (fresh.length > 0) current.messages = [...current.messages, ...fresh].slice(-MESSAGE_CAP);
    deps.redraw();
  }

  function leaveChat(): void {
    if (chat) drafts.set(chat.taskId, chat.draft);
    chat = null;
    chatLoop.stop();
  }

  return {
    snapshot: () => ({
      health,
      sections,
      dashboardUrl,
      notice,
      tab,
      now: readAt,
      chat: chat ? { ...chat } : null,
    }),
    selectTab: (next) => {
      if (tab === next) return;
      tab = next;
      notice = null;
      deps.redraw();
    },
    setShown: (value) => {
      if (shown === value || stopped) return;
      shown = value;
      if (value) {
        listLoop.start();
        if (chat) chatLoop.start();
      } else {
        listLoop.stop();
        chatLoop.stop();
      }
    },
    follow: (target) => {
      if (chat?.taskId === target.taskId) return;
      leaveChat();
      notice = null;
      chat = {
        taskId: target.taskId,
        title: target.title,
        messages: [],
        canMessage: null,
        ended: false,
        error: null,
        sending: false,
        draft: drafts.get(target.taskId) ?? "",
        next: 0,
        seen: new Set(),
      };
      deps.redraw();
      if (shown) chatLoop.start();
    },
    back: () => {
      leaveChat();
      notice = null;
      deps.redraw();
    },
    following: () => chat !== null,
    setDraft: (text) => {
      // No redraw: the field already shows what was typed, and a redraw per key would fight it.
      if (chat) chat.draft = text;
    },
    send: async (text) => {
      const current = chat;
      if (!current || current.ended) return;
      // A message of only whitespace is not a message; anything else goes as typed, unchanged.
      if (text.trim() === "") {
        notice = { tone: "error", text: "Write a message first." };
        return deps.redraw();
      }
      // One message in flight per followed session: a second Enter is not a second message.
      if (current.sending) return;
      current.sending = true;
      deps.redraw();
      try {
        const result = await deps.send(current.taskId, text);
        if (result.kind === "ok") {
          // Clear only what was sent, and only while it is still what the person has typed.
          if (current.draft === text) current.draft = "";
          drafts.delete(current.taskId);
          notice = { tone: "ok", text: "Sent. It waits for the current turn if the session is busy." };
          if (chat === current) await readChat();
        } else {
          // The draft stays in the field: nothing was sent, nothing is lost.
          notice = { tone: "error", text: result.kind === "error" && result.message ? `Not sent: ${result.message}` : "Not sent. Mission Control didn't take the message." };
        }
      } finally {
        current.sending = false;
        deps.redraw();
      }
    },
    stop: () => {
      stopped = true;
      listLoop.stop();
      chatLoop.stop();
    },
  };
}

/**
 * One read at a time, then one timer for the next. `start` reads at once; a `start` during a read
 * waits for it rather than starting a second.
 */
function loop(deps: Pick<InboxControllerDeps, "after" | "log">, delay: () => number, read: () => Promise<void>): { start: () => void; stop: () => void } {
  let running = false;
  let inFlight = false;
  let timer: { cancel: () => void } | null = null;

  async function tick(): Promise<void> {
    timer = null;
    if (!running || inFlight) return;
    inFlight = true;
    try {
      await read();
    } catch (error) {
      deps.log(`mission-controller inbox: a read failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight = false;
    }
    if (running) timer = deps.after(delay(), () => void tick());
  }

  return {
    start: () => {
      if (running) return;
      running = true;
      void tick();
    },
    stop: () => {
      running = false;
      timer?.cancel();
      timer = null;
    },
  };
}
