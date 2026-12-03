import type {
  HomeDispatchAnswerRequest,
  HomeDispatchInbox,
  HomeDispatchReceipt,
  HomeDispatchResident,
  HomeDispatchResidents,
  HomeDispatchTranscript,
  HomeSessionRegistrationAnswer,
} from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { refusalText } from "../../mod/pane/controller.ts";
import { plain } from "../../mod/pane/text.ts";
import {
  answerable,
  approvable,
  askKey,
  groupInbox,
  residentActions,
  shortRevision,
  withoutAnswered,
  type InboxSections,
  type InboxTab,
  type ResidentAction,
} from "./inbox-model.ts";
import type { AnswerTarget, ChatSnapshot, Health, InboxSnapshot, PlanTarget, ResidentTarget } from "./inbox-view.ts";
import { isModApiRefusal } from "./version.ts";

type PaneDecision = Extract<HomeDispatchAnswerRequest, { action: "answer" | "approve_plan" | "request_changes" }>;

/** What the pane sends to `POST /dispatch/answers`, less the calling session, which `inbox-pane.ts` adds. */
export type InboxAnswerRequest = PaneDecision extends infer R ? (R extends unknown ? Omit<R, "sessionId" | "cwd" | "fromForm"> : never) : never;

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
  /** `POST /dispatch/answers`: an answer, a plan approval or a request for changes. The pane adds the calling session. */
  answer: (request: InboxAnswerRequest) => Promise<DaemonResult<HomeDispatchReceipt>>;
  /** `POST /dispatch/residents/{runId}/{action}`: run now, pause or resume. The pane adds the calling session. */
  residentAction: (runId: string, action: ResidentAction) => Promise<DaemonResult<unknown>>;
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
  /** What the person typed under a Needs you question, kept per ask so a redraw or a tab switch loses nothing. */
  setAnswerDraft: (reviewId: string, text: string) => void;
  /** Answers a waiting question in place with one of its options or the person's words. */
  answer: (ask: AnswerTarget, what: { option: string } | { text: string }) => Promise<void>;
  /** Approves the plan at the revision the person read; a plan revised since is refused, not approved. */
  approve: (plan: PlanTarget) => Promise<void>;
  /** Opens or closes the plan's "What should change?" field, one plan at a time, as v1's pane does. */
  toggleChanges: (plan: PlanTarget) => void;
  /** What the person typed as changes, kept per plan revision: feedback written for one is not sent to another. */
  setChangesDraft: (plan: PlanTarget, text: string) => void;
  /** Sends what should change about the revision the person read. Blank feedback is refused. */
  requestChanges: (plan: PlanTarget, text: string) => Promise<void>;
  /** Runs, pauses or resumes a resident, when its state as last read still allows the action. */
  residentAction: (run: ResidentTarget, action: ResidentAction) => Promise<void>;
  stop: () => void;
}

/** What a resident action did, in v1's words for its notice. */
const RESIDENT_DONE: Readonly<Record<ResidentAction, string>> = {
  "run-now": "run requested",
  pause: "paused",
  resume: "resumed",
};

type Failure = Exclude<DaemonResult<unknown>, { kind: "ok" }>;

function healthOf(failure: Failure): Health {
  switch (failure.kind) {
    case "error":
      return isModApiRefusal(failure) ? "outdated" : "down";
    case "down":
      return "down";
    case "unauthorized":
      return "unauthorized";
    case "off":
      return "off";
  }
}

export function createInboxController(deps: InboxControllerDeps): InboxController {
  let health: Health = "connecting";
  /** The last list read, as the daemon answered it. */
  let read: { inbox: HomeDispatchInbox; runs: HomeDispatchResident[] } | null = null;
  /** `read` grouped, less what the person has answered. */
  let sections: InboxSections | null = null;
  let dashboardUrl: string | null = null;
  let notice: InboxSnapshot["notice"] = null;
  let readAt = 0;
  /** Running first: the tab a person opens the pane for. */
  let tab: InboxTab = "sessions";
  let registered = false;
  let failures = 0;
  let shown = false;
  let stopped = false;

  let chat: (ChatSnapshot & { next: number; seen: Set<string> }) | null = null;
  /** Drafts per followed task, so Back or a switch loses nothing the person typed. */
  const drafts = new Map<string, string>();
  /** Answer drafts per ask (`reviewId`): a new question under the same task starts empty. */
  const answerDrafts = new Map<string, string>();
  /** Asks answered and sent (`askKey`), hidden until the daemon stops listing them. */
  const answered = new Set<string>();
  /** The ask (`reviewId`) whose answer is on its way. One at a time, as v1's pane sends them. */
  let answering: string | null = null;
  /** The plan (`askKey`) whose "What should change?" field is open. */
  let changing: string | null = null;
  /** Change requests per plan revision (`askKey`): a revised plan starts with an empty field. */
  const changeDrafts = new Map<string, string>();
  /** The resident (`runId`) whose action is on its way. One at a time, as v1's pane sends them. */
  let acting: string | null = null;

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
    read = { inbox: inbox.value, runs };
    forgetSettled(inbox.value);
    regroup();
    deps.redraw();
  }

  function regroup(): void {
    sections = read ? withoutAnswered(groupInbox(read.inbox, read.runs), answered) : null;
  }

  /** Once the daemon stops listing an ask, what was answered or typed for it is let go. */
  function forgetSettled(inbox: HomeDispatchInbox): void {
    const listed = inbox.items.flatMap((item) => (item.pending ? [item.pending] : []));
    const keys = new Set(listed.map(askKey));
    const reviews = new Set(listed.map((pending) => pending.reviewId));
    for (const key of answered) if (!keys.has(key)) answered.delete(key);
    for (const reviewId of answerDrafts.keys()) if (!reviews.has(reviewId)) answerDrafts.delete(reviewId);
    for (const key of changeDrafts.keys()) if (!keys.has(key)) changeDrafts.delete(key);
    if (changing !== null && !keys.has(changing)) changing = null;
  }

  const waitingItem = (ask: AnswerTarget) => sections?.needsYou.find((candidate) => candidate.taskId === ask.taskId && candidate.pending?.reviewId === ask.reviewId);

  /**
   * Sends one answer or decision for an ask that is waiting, as v1's pane sends them: one in flight
   * at a time, the ask hidden at once on success and the list read again, and a refusal worded by
   * v1 with what was typed kept. `key` is the ask at the revision the person acted on, taken before
   * the call, so a read mid-flight cannot change what is hidden. `settled` clears what was typed.
   */
  async function submit(title: string, key: string, request: InboxAnswerRequest, settled: () => void): Promise<void> {
    // One answer in flight: a second press is not a second answer.
    if (answering !== null) return;
    answering = request.reviewId;
    notice = null;
    deps.redraw();
    try {
      const result = await deps.answer(request);
      if (result.kind === "ok") {
        answered.add(key);
        settled();
        notice = { tone: "ok", text: `Sent to "${plain(title)}": ${plain(result.value.sent)}` };
        regroup();
        // Read the list now, so the task's next state shows without waiting for the poll.
        listLoop.now();
      } else {
        // What was typed stays in the field: nothing was sent, nothing is lost.
        notice = { tone: "error", text: refusalText(result, read?.inbox.items.map((candidate) => candidate.taskId) ?? []) };
        // An ask that moved on is read again, so the new one is what shows.
        if (result.kind === "error" && (result.status === 409 || result.status === 404)) listLoop.now();
      }
    } finally {
      answering = null;
      deps.redraw();
    }
  }

  /**
   * The plan still waiting at the revision the person read, or null with the person told and nothing
   * sent, in v1's words. Feedback written for an older revision is not carried to the new one.
   */
  function livePlan(plan: PlanTarget, then: string) {
    const live = sections?.needsYou.find((candidate) => candidate.taskId === plan.taskId);
    if (live && approvable(live) && live.pending.reviewId === plan.reviewId && live.pending.revisionHash === plan.revisionHash) return live;
    const now = live?.pending?.revisionHash ? ` Revision ${shortRevision(live.pending.revisionHash)} is now shown.` : "";
    if (changing === askKey(plan)) changing = null;
    notice = { tone: "error", text: `The plan changed since you read it.${now} Review it, then ${then}. Nothing was sent.` };
    deps.redraw();
    return null;
  }

  function failed(failure: Failure): void {
    // Any answer other than ok may mean the daemon restarted and forgot this session.
    registered = false;
    failures += 1;
    health = healthOf(failure);
    if (failure.kind === "error" && !isModApiRefusal(failure)) deps.log(`mission-controller inbox: the daemon answered ${failure.status}${failure.message ? `: ${failure.message}` : ""}`);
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
    current.live = { state: reply.value.state, elapsedMs: reply.value.elapsedMs, subagents: reply.value.subagents };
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
      answering,
      answerDrafts: new Map(answerDrafts),
      changing,
      changeDrafts: new Map(changeDrafts),
      acting,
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
        live: null,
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
    setAnswerDraft: (reviewId, text) => {
      // No redraw, as with the composer: the field already shows what was typed.
      answerDrafts.set(reviewId, text);
    },
    answer: async (ask, what) => {
      if ("text" in what && what.text.trim() === "") {
        notice = { tone: "error", text: "Write an answer first." };
        return deps.redraw();
      }
      // One answer in flight: a second press is not a second answer (`submit` holds the same line).
      if (answering !== null) return;
      const item = waitingItem(ask);
      if (!item || !answerable(item)) {
        notice = { tone: "error", text: "This question is no longer waiting. Nothing was sent." };
        return deps.redraw();
      }
      await submit(item.title, askKey(item.pending), { action: "answer", ...ask, ...what }, () => answerDrafts.delete(ask.reviewId));
    },
    approve: async (plan) => {
      const item = livePlan(plan, "approve");
      if (!item) return;
      const key = askKey(plan);
      await submit(item.title, key, { action: "approve_plan", ...plan }, () => {
        if (changing === key) changing = null;
        changeDrafts.delete(key);
      });
    },
    toggleChanges: (plan) => {
      const key = askKey(plan);
      changing = changing === key ? null : key;
      deps.redraw();
    },
    setChangesDraft: (plan, text) => {
      // No redraw, as with the composer: the field already shows what was typed.
      changeDrafts.set(askKey(plan), text);
    },
    requestChanges: async (plan, text) => {
      // Feedback is for the revision the person read: a plan revised since is refused, not sent.
      const item = livePlan(plan, "send changes");
      if (!item) return;
      if (text.trim() === "") {
        notice = { tone: "error", text: "Say what should change first." };
        return deps.redraw();
      }
      const key = askKey(plan);
      await submit(item.title, key, { action: "request_changes", taskId: plan.taskId, reviewId: plan.reviewId, text }, () => {
        if (changing === key) changing = null;
        changeDrafts.delete(key);
      });
    },
    residentAction: async (target, action) => {
      // One action in flight: a second press is not a second run.
      if (acting !== null) return;
      // The state the buttons were drawn for may have moved on; an action it no longer allows is not sent.
      const live = read?.runs.find((candidate) => candidate.runId === target.runId);
      if (!live || !residentActions(live).includes(action)) {
        notice = { tone: "error", text: `${plain(target.name)} changed since it was read. Nothing was sent.` };
        listLoop.now();
        return deps.redraw();
      }
      acting = target.runId;
      notice = null;
      deps.redraw();
      try {
        const result = await deps.residentAction(target.runId, action);
        if (result.kind === "ok") {
          notice = { tone: "ok", text: `${plain(live.name)}: ${RESIDENT_DONE[action]}.` };
          // Read the list now, so the resident's new state shows without waiting for the poll.
          listLoop.now();
        } else {
          notice = { tone: "error", text: refusalText(result, [live.runId, live.taskId]) };
          // A resident that moved on is read again, so its current state and actions are what show.
          if (result.kind === "error" && (result.status === 409 || result.status === 404)) listLoop.now();
        }
      } finally {
        acting = null;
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
 * waits for it rather than starting a second. `now` brings a running loop's next read forward; a
 * read already in flight stands for it.
 */
function loop(deps: Pick<InboxControllerDeps, "after" | "log">, delay: () => number, read: () => Promise<void>): { start: () => void; stop: () => void; now: () => void } {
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
    now: () => {
      if (!running || inFlight) return;
      timer?.cancel();
      void tick();
    },
  };
}
