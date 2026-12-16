import type {
  HomeDispatchAnswerRequest,
  HomeDispatchFixRequest,
  HomeDispatchFixResult,
  HomeDispatchInbox,
  HomeDispatchLaunchContext,
  HomeDispatchReceipt,
  HomeDispatchResident,
  HomeDispatchResidents,
  HomeDispatchTranscript,
  HomeSessionRegistrationAnswer,
} from "@shared/home-dispatch.ts";
import type { HomeDispatchRetroResult } from "@shared/home-dispatch-retro.ts";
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
import { answersToSend, canSubmit, formOf, isAnswered, unappliedRewrite, type FormAnswer, type FormTarget } from "./inbox-form.ts";
import { FIX_STALE_TEXT, fixDoneText, grantCount, offeredFix, type FixTarget } from "./inbox-fixes.ts";
import type { LaunchCardState } from "./inbox-launch.ts";
import { RETRO_DAEMON_OLDER, retroRefusalNote, retroResultLine, type RetroNote, type RetroTarget } from "./inbox-retro.ts";
import { isLaunchTurn } from "./inbox-transcript.ts";
import type { AnswerTarget, ChatSnapshot, FollowTarget, Health, InboxSnapshot, PlanTarget, ResidentTarget } from "./inbox-view.ts";
import { isModApiRefusal } from "./version.ts";

type PaneDecision = Extract<HomeDispatchAnswerRequest, { action: "answer" | "approve_plan" | "request_changes" | "answer_decisions" | "dismiss_decisions" }>;

/** `FormProgress` as the controller edits it. The snapshot hands the view a copy. */
type MutableProgress = { revisionHash: string; step: number; answers: Map<string, FormAnswer>; rewriting: boolean; drafts: Map<string, string> };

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
  /** `GET /dispatch/tasks/{taskId}/launch-context`: read once, when a followed conversation shows its launch turn. */
  launchContext: (taskId: string) => Promise<DaemonResult<HomeDispatchLaunchContext>>;
  send: (taskId: string, text: string) => Promise<DaemonResult<{ ok: true; at: number }>>;
  /** `POST /dispatch/answers`: an answer, a plan approval or a request for changes. The pane adds the calling session. */
  answer: (request: InboxAnswerRequest) => Promise<DaemonResult<HomeDispatchReceipt>>;
  /** `POST /dispatch/residents/{runId}/{action}`: run now, pause or resume. The pane adds the calling session. */
  residentAction: (runId: string, action: ResidentAction) => Promise<DaemonResult<unknown>>;
  /** `POST /dispatch/tasks/{taskId}/retro`: starts the task's retro. */
  retro: (taskId: string) => Promise<DaemonResult<HomeDispatchRetroResult>>;
  /** `POST /dispatch/workflow-fixes`: one fix a blocked run offered. The pane adds the calling session. */
  fix: (request: Omit<HomeDispatchFixRequest, "sessionId" | "cwd">) => Promise<DaemonResult<HomeDispatchFixResult>>;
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
  /** Records the option chosen for one decision of a form and moves on to the next. */
  formChoose: (form: FormTarget, decisionId: string, option: string) => void;
  /** Records the person's own wording for one decision of a form, as typed, and moves on. Blank is refused. */
  formRewrite: (form: FormTarget, decisionId: string, text: string) => Promise<void>;
  /** Opens or closes the field for the person's own wording. */
  formWriting: (form: FormTarget, open: boolean) => void;
  /** What was typed in that field, kept per decision so going back loses nothing. */
  setFormDraft: (form: FormTarget, decisionId: string, text: string) => void;
  /** Shows the next or previous decision; answers already given stay. */
  formStep: (form: FormTarget, delta: 1 | -1) => void;
  /** Sends every answer together, only once every decision has one, for the version of the form the person read. */
  formSubmit: (form: FormTarget) => Promise<void>;
  /** Sends nothing but a dismissal, which the agent reads as it reads one from the dashboard. */
  formDismiss: (form: FormTarget) => Promise<void>;
  /** Runs, pauses or resumes a resident, when its state as last read still allows the action. */
  residentAction: (run: ResidentTarget, action: ResidentAction) => Promise<void>;
  /** Raises or lowers a grant's rounds by one, inside the range the daemon offered. */
  fixCount: (fix: FixTarget, delta: 1 | -1) => void;
  /** Runs a fix the inbox offered, or opens its confirmation first when it has one. */
  fixAsk: (fix: FixTarget) => Promise<void>;
  /** Closes the open confirmation without sending anything. */
  fixCancel: () => void;
  /** What was typed for the open confirmation's phrase. */
  setFixPhrase: (text: string) => void;
  /** Sends a fix. One that asks for a phrase is sent only when exactly that phrase was typed. */
  fixRun: (fix: FixTarget, phrase: string | null) => Promise<void>;
  /** Closes the notice on screen, as a click on it or its Dismiss button does. */
  dismissNotice: () => void;
  /**
   * Starts a task's retro, from its Run retro button or the picker. One at a time: a press while one is
   * on its way sends nothing. The result is kept as a line on the task's row (`retroNotes`).
   */
  runRetro: (target: RetroTarget) => Promise<void>;
  /** Closes a task's retro result line. */
  dismissRetro: (taskId: string) => void;
  /**
   * `/mission-retro`: runs the retro for the followed worker, or opens the picker when none is
   * followed. Says what it did, or why it could not, for the command to show.
   */
  retroCommand: () => Promise<RetroCommandOutcome>;
  /** Leaves the retro picker, starting nothing. */
  closeRetroPicker: () => void;
  /** Whether the retro picker shows in place of the list. */
  picking: () => boolean;
  /**
   * Whether the Headless mode flag is on, as a registration just answered. The pane numbers its cards
   * and orders Running by launch only while it is. Each list read also carries the flag, so turning it
   * on or off shows at the next poll.
   */
  setShortcuts: (on: boolean) => void;
  /** The chord each shortcut command is bound to in the person's keybindings file (`boundChords`). */
  setChords: (chords: ReadonlyMap<string, string>) => void;
  /** Shows or hides the shortcut sheet, and says whether it now shows. */
  toggleSheet: () => boolean;
  /** Opens or closes "Added by Mission Control"; opening one that could not be read reads it again. */
  toggleLaunch: (taskId: string) => void;
  /** Opens one section of the card, closing any other, or closes it. */
  toggleLaunchSection: (taskId: string, sectionId: string) => void;
  /**
   * `ctrl+x i` while the shortcuts are on: leaves a followed conversation, or the sheet, for the list,
   * and says it did. False when the list already shows or the flag is off, so the chord shows or hides
   * the pane as `/mission-control-inbox` does.
   */
  toList: () => boolean;
  /** Session (or resident) `slot`, from 1, to follow, from a list read fresh for the keypress. */
  slot: (kind: "session" | "resident", slot: number) => Promise<JumpOutcome>;
  /**
   * The next (`1`) or previous (`-1`) of whatever is followed, a session or a resident, wrapping at
   * either end. With nothing followed, the first or last session.
   */
  step: (delta: 1 | -1) => Promise<JumpOutcome>;
  /** Reads the list now, as after a pane action, so a change made elsewhere (a chat-confirmed fix) shows without the poll. */
  refresh: () => void;
  stop: () => void;
}

/** What `/mission-retro` did: started a retro for the followed worker, opened the picker, or could not. */
export type RetroCommandOutcome = { kind: "started"; target: RetroTarget } | { kind: "picker" } | { kind: "refused"; text: string };

/** Where a shortcut goes: the conversation to follow, or the one line that says why there is none. */
export type JumpOutcome = { kind: "follow"; target: FollowTarget } | { kind: "refused"; text: string };

/** Why no retro started when the daemon did not answer the call, worded for a retro rather than the dashboard's "nothing was sent". */
const RETRO_UNREACHABLE: Readonly<Record<"down" | "unauthorized" | "off", string>> = {
  down: "Mission Control is not running, so no retro started.",
  unauthorized: "Mission Control refused this session's token, so no retro started. Run `mctl doctor`.",
  off: "Mission Control's headless mode is off, so no retro started.",
};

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

  let chat: (Omit<ChatSnapshot, "launch"> & { next: number; seen: Set<string> }) | null = null;
  /**
   * Each followed task's launch card, kept across Back, a switch and every poll, so reading the
   * conversation never folds a card the person opened. What it shows is fixed at launch, so it is
   * read once per task and never on the chat poll.
   */
  const launches = new Map<string, LaunchCardState>();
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
  /** Where the person is in each form they are answering, by `reviewId`; kept across a redraw, a tab and a poll. */
  const forms = new Map<string, MutableProgress>();
  /** The resident (`runId`) whose action is on its way. One at a time, as v1's pane sends them. */
  let acting: string | null = null;
  /** The rounds the person chose for each grant (`requestId`); a grant with none uses the daemon's suggestion. */
  const fixCounts = new Map<string, number>();
  /** The fix (`requestId`) whose confirmation is open, and what was typed for its phrase. One at a time. */
  let fixConfirming: string | null = null;
  let fixPhrase = "";
  /** The fix (`requestId`) on its way. One at a time, as v1's pane sends them. */
  let fixRunning: string | null = null;
  /** The Headless mode flag as the last registration answered it. */
  let shortcuts = false;
  let chords: ReadonlyMap<string, string> = new Map();
  let sheet = false;
  /** Tasks whose retro has started, or whose text sits in a prompt box: no button for them, after a close and reopen too. */
  const retroStarted = new Set<string>();
  /** What happened to each task's retro, drawn as a line on its row until dismissed. */
  const retroNotes = new Map<string, RetroNote>();
  /** The task whose retro is on its way. One at a time. */
  let retroRunning: string | null = null;
  /** `/mission-retro` is asking which task. */
  let picking = false;

  const listLoop = loop(deps, () => listDelay(), readList);
  const chatLoop = loop(deps, () => POLL.chatMs, readChat);

  function listDelay(): number {
    if (failures === 0) return POLL.listMs;
    return Math.min(POLL.listMs * 2 ** (failures - 1), POLL.backoffCapMs);
  }

  /**
   * Reads are stamped when they start. A read that finishes after a newer one has committed is
   * dropped, so a poll begun before a fix cannot put its pre-fix inbox back over the post-fix read.
   */
  let readsStarted = 0;
  let readsCommitted = 0;

  async function readList(): Promise<void> {
    const stamp = ++readsStarted;
    if (!registered) {
      const answer = await deps.register();
      // A newer read committed while this one waited, so its answer, good or bad, is out of date.
      if (stamp < readsCommitted) return;
      if (answer.kind !== "ok") return failed(answer);
      registered = true;
      dashboardUrl = answer.value.dashboardUrl;
      shortcuts = answer.value.keyboardShortcuts === true;
    }
    const [inbox, residents, at] = await Promise.all([deps.inbox(), deps.residents(), deps.now()]);
    if (stamp < readsCommitted) return;
    if (inbox.kind !== "ok") return failed(inbox);
    // A daemon without the residents route still has an inbox worth showing.
    const runs = residents.kind === "ok" ? residents.value.residents : [];
    if (residents.kind !== "ok") deps.log(`mission-controller inbox: residents unavailable (${residents.kind})`);
    readsCommitted = stamp;
    failures = 0;
    health = "live";
    readAt = at;
    read = { inbox: inbox.value, runs };
    // Every list read carries the flag, so turning it on or off shows at the next poll, not the next chord.
    if (inbox.value.keyboardShortcuts !== undefined) applyShortcuts(inbox.value.keyboardShortcuts);
    forgetSettled(inbox.value);
    regroup();
    deps.redraw();
  }

  function regroup(): void {
    sections = read ? withoutAnswered(groupInbox(read.inbox, read.runs, { launchOrder: shortcuts, retroRows: shortcuts }), answered) : null;
  }

  /** Once the daemon stops listing an ask, what was answered or typed for it is let go. */
  function forgetSettled(inbox: HomeDispatchInbox): void {
    const listed = inbox.items.flatMap((item) => (item.pending ? [item.pending] : []));
    const keys = new Set(listed.map(askKey));
    const reviews = new Set(listed.map((pending) => pending.reviewId));
    for (const key of answered) if (!keys.has(key)) answered.delete(key);
    for (const reviewId of answerDrafts.keys()) if (!reviews.has(reviewId)) answerDrafts.delete(reviewId);
    for (const key of changeDrafts.keys()) if (!keys.has(key)) changeDrafts.delete(key);
    // A form that is gone, or was revised since the person began, starts over: the answers were for other words.
    const live = new Map(listed.flatMap((pending) => (pending.form ? [[pending.reviewId, pending.form.revisionHash] as const] : [])));
    for (const [reviewId, progress] of forms) if (live.get(reviewId) !== progress.revisionHash) forms.delete(reviewId);
    if (changing !== null && !keys.has(changing)) changing = null;
    // A fix the daemon stopped offering (the run moved on) takes its chosen count and open confirmation with it.
    const offered = new Set(inbox.items.flatMap((item) => (item.run?.fixes ?? []).flatMap((fix) => (fix.requestId ? [fix.requestId] : []))));
    for (const requestId of fixCounts.keys()) if (!offered.has(requestId)) fixCounts.delete(requestId);
    if (fixConfirming !== null && !offered.has(fixConfirming)) {
      fixConfirming = null;
      fixPhrase = "";
    }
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
   * The form still waiting at the version the person read, with the person's progress in it, or null
   * with the person told and nothing sent. A form revised since is read again, and its progress is dropped.
   */
  function liveForm(target: FormTarget, then: string) {
    const live = sections?.needsYou.find((candidate) => candidate.taskId === target.taskId && candidate.pending?.reviewId === target.reviewId);
    const form = live ? formOf(live) : undefined;
    if (live && form && form.revisionHash === target.revisionHash) {
      let progress = forms.get(target.reviewId);
      if (!progress || progress.revisionHash !== form.revisionHash) {
        progress = { revisionHash: form.revisionHash, step: 0, answers: new Map(), rewriting: false, drafts: new Map() };
        forms.set(target.reviewId, progress);
      }
      return { item: live, form, progress };
    }
    forms.delete(target.reviewId);
    notice = { tone: "error", text: `This review is no longer waiting as you read it. Read it again, then ${then}. Nothing was sent.` };
    listLoop.now();
    deps.redraw();
    return null;
  }

  /** Records an answer for a decision and shows the next one, if there is one. */
  function recordAnswer(target: FormTarget, decisionId: string, answer: FormAnswer, then: string): void {
    const live = liveForm(target, then);
    if (!live) return;
    const index = live.form.decisions.findIndex((decision) => decision.id === decisionId);
    if (index === -1) return;
    live.progress.answers.set(decisionId, answer);
    // Choosing an option drops wording typed but never applied; applying wording makes it the answer.
    if (answer.text === undefined) live.progress.drafts.delete(decisionId);
    live.progress.rewriting = false;
    live.progress.step = Math.min(index + 1, live.form.decisions.length - 1);
    notice = null;
    deps.redraw();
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
    // Headless mode off answers every /dispatch route 404, which the client reports as kind "off", so no
    // inbox read can carry the flag. Treat that answer, and a bare 404, as the shortcuts being off: the
    // keycaps, the launch order and the sheet go at the next poll.
    if ((failure.kind === "off" || (failure.kind === "error" && failure.status === 404)) && applyShortcuts(false)) regroup();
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
      } else if (reply.kind === "error" && reply.status === 403) {
        // A refusal is final: the daemon will answer the same next time, so stop and say why.
        current.error = reply.message?.trim() || "Mission Control would not let this session read the conversation.";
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
    if (!launches.has(current.taskId) && fresh.some(isLaunchTurn)) void readLaunch(current.taskId);
    deps.redraw();
  }

  /** Reads a task's launch card. A refusal leaves it marked, and opening the card tries again. */
  async function readLaunch(taskId: string): Promise<void> {
    const state = launches.get(taskId) ?? { read: "loading", open: false, section: null };
    launches.set(taskId, { ...state, read: "loading" });
    deps.redraw();
    const reply = await deps.launchContext(taskId);
    const latest = launches.get(taskId) ?? state;
    if (reply.kind !== "ok") deps.log(`mission-controller inbox: launch context unavailable for ${taskId} (${reply.kind})`);
    launches.set(taskId, { ...latest, read: reply.kind === "ok" ? reply.value : "failed" });
    deps.redraw();
  }

  /**
   * The list read again for a shortcut, so a session launched since the last poll already has its
   * number. A read that fails falls back to the last one.
   */
  async function freshSections(): Promise<InboxSections | null> {
    try {
      await readList();
    } catch (error) {
      deps.log(`mission-controller inbox: a read for a shortcut failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return sections;
  }

  /** The Headless mode flag as a registration or a list read reports it. The caller regroups and redraws. */
  function applyShortcuts(on: boolean): boolean {
    if (shortcuts === on) return false;
    shortcuts = on;
    if (!on) sheet = false;
    return true;
  }

  // Fixes are offered only while Headless mode is on: a read kept from before it went off offers none, so no handler can send one.
  const itemOf = (taskId: string) => (shortcuts ? sections?.items.find((candidate) => candidate.taskId === taskId) : undefined);

  /** The fix the person pressed is no longer one the latest read offers: say so, read again, send nothing. */
  function fixGone(taskId: string): void {
    fixConfirming = null;
    fixPhrase = "";
    notice = { tone: "error", text: "That fix is no longer on offer for this run. The card is read again. Nothing was sent.", taskId };
    listLoop.now();
    deps.redraw();
  }

  /** The list read now and awaited, so the card a fix changed shows its new state when the call returns. */
  async function readNow(): Promise<void> {
    try {
      await readList();
    } catch (error) {
      deps.log(`mission-controller inbox: a read after a fix failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Sends one fix the inbox offered. The daemon decides everything: which fixes a run has, which
   * counts are valid, whether the offer is still current. This only checks what the pane can know
   * without deciding it: that the fix is still on the list it read, and that a phrase it was told to
   * collect was typed. One fix in flight at a time, so a second press is not a second fix.
   */
  async function runFix(target: FixTarget, phrase: string): Promise<void> {
    if (fixRunning !== null) return;
    const item = itemOf(target.taskId);
    const fix = offeredFix(item, target);
    if (!item || !fix) return fixGone(target.taskId);
    const required = fix.confirmation?.requirePhrase;
    if (required !== undefined && phrase !== required) {
      notice = { tone: "error", text: `Type the phrase "${plain(required)}" exactly to confirm. Nothing was sent.`, taskId: target.taskId };
      return deps.redraw();
    }
    const rounds = fix.grant ? grantCount(fix, fixCounts.get(target.requestId)) : undefined;
    fixRunning = target.requestId;
    notice = null;
    deps.redraw();
    try {
      const result = await deps.fix({
        taskId: target.taskId,
        runId: target.runId,
        fixId: target.fixId,
        requestId: target.requestId,
        ...(rounds !== undefined ? { rounds } : {}),
        ...(required !== undefined ? { confirmPhrase: phrase } : {}),
      });
      fixConfirming = null;
      fixPhrase = "";
      if (result.kind === "ok") {
        fixCounts.delete(target.requestId);
        notice = { tone: "ok", text: fixDoneText(item.title, fix, result.value), taskId: target.taskId };
        await readNow();
      } else if (result.kind === "error" && result.code === "stale") {
        // The run was fixed elsewhere first: nothing was granted, and the card is read again to say where it stands.
        notice = { tone: "error", text: FIX_STALE_TEXT, taskId: target.taskId };
        await readNow();
      } else {
        const text = result.kind === "error"
          ? (result.message ? plain(result.message) : `Mission Control refused it (status ${result.status}). Nothing was sent.`)
          : refusalText(result, read?.inbox.items.map((candidate) => candidate.taskId) ?? []);
        notice = { tone: "error", text, taskId: target.taskId };
        // An offer that moved on is read again, so what shows is what the daemon offers now.
        if (result.kind === "error" && (result.status === 409 || result.status === 404)) await readNow();
      }
    } finally {
      fixRunning = null;
      deps.redraw();
    }
  }

  /**
   * Starts one task's retro. The daemon decides everything (whether the worker can take it, whether
   * the skill is on); this keeps one in flight, remembers that a retro started so its button does not
   * come back, and words the answer for the task's row.
   */
  async function runRetro(target: RetroTarget): Promise<void> {
    if (retroRunning !== null || !shortcuts) return;
    if (retroStarted.has(target.taskId) && retroNotes.get(target.taskId)?.sticky) return;
    retroRunning = target.taskId;
    retroNotes.delete(target.taskId);
    picking = false;
    deps.redraw();
    try {
      const result = await deps.retro(target.taskId);
      if (result.kind === "ok" && result.value.ok) {
        retroStarted.add(target.taskId);
        retroNotes.set(target.taskId, { tone: "ok", text: retroResultLine(target.title, result.value), sticky: false });
        // Read the list now: the daemon stops offering the retro, and the task's state may have moved on.
        listLoop.now();
      } else if (result.kind === "ok") {
        const note = retroRefusalNote(result.value);
        // Text in the prompt box that was not sent: a retry would type it twice, so the button stays gone.
        if (note.sticky) retroStarted.add(target.taskId);
        retroNotes.set(target.taskId, note);
      } else if (result.kind === "error") {
        const gone = result.status === 404 && result.message === undefined;
        retroNotes.set(target.taskId, { tone: "error", text: gone ? RETRO_DAEMON_OLDER : (result.message ? plain(result.message) : `Mission Control refused it (status ${result.status}). No retro started.`), sticky: false });
      } else {
        retroNotes.set(target.taskId, { tone: "error", text: RETRO_UNREACHABLE[result.kind], sticky: false });
      }
    } finally {
      retroRunning = null;
      deps.redraw();
    }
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
      chat: chat ? { ...chat, launch: launches.get(chat.taskId) ?? null } : null,
      answering,
      answerDrafts: new Map(answerDrafts),
      changing,
      changeDrafts: new Map(changeDrafts),
      forms: new Map(forms),
      acting,
      fixes: { counts: new Map(fixCounts), confirming: fixConfirming, phrase: fixPhrase, running: fixRunning },
      retro: { started: new Set(retroStarted), running: retroRunning, notes: new Map(retroNotes), picking },
      shortcuts: shortcuts ? { chords, sheet } : null,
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
        // The pane reopens on the list, and a sheet chord pressed while it is hidden shows the sheet.
        sheet = false;
      }
    },
    toggleLaunch: (taskId) => {
      const state = launches.get(taskId);
      if (!state) return;
      const open = !state.open;
      launches.set(taskId, { ...state, open });
      if (open && state.read === "failed") void readLaunch(taskId);
      else deps.redraw();
    },
    toggleLaunchSection: (taskId, sectionId) => {
      const state = launches.get(taskId);
      if (!state) return;
      launches.set(taskId, { ...state, section: state.section === sectionId ? null : sectionId });
      deps.redraw();
    },
    follow: (target) => {
      sheet = false;
      picking = false;
      if (chat?.taskId === target.taskId) return deps.redraw();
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
      picking = false;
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
    formChoose: (target, decisionId, option) => recordAnswer(target, decisionId, { option }, "choose again"),
    formRewrite: async (target, decisionId, text) => {
      if (text.trim() === "") {
        notice = { tone: "error", text: "Write your wording first." };
        return deps.redraw();
      }
      // As typed: the agent commits these words, so nothing is trimmed here or on the way.
      recordAnswer(target, decisionId, { text }, "write it again");
    },
    formWriting: (target, open) => {
      const live = liveForm(target, "rewrite it");
      if (!live) return;
      live.progress.rewriting = open;
      deps.redraw();
    },
    setFormDraft: (target, decisionId, text) => {
      // No redraw, as with the composer: the field already shows what was typed.
      forms.get(target.reviewId)?.drafts.set(decisionId, text);
    },
    formStep: (target, delta) => {
      const live = liveForm(target, "go on");
      if (!live) return;
      live.progress.step = Math.min(Math.max(live.progress.step + delta, 0), live.form.decisions.length - 1);
      live.progress.rewriting = false;
      deps.redraw();
    },
    formSubmit: async (target) => {
      // One answer in flight: a second press is not a second answer (`submit` holds the same line).
      if (answering !== null) return;
      const live = liveForm(target, "submit");
      if (!live) return;
      const unapplied = unappliedRewrite(live.form, live.progress.answers, live.progress.drafts);
      if (unapplied !== null) {
        notice = { tone: "error", text: `Press "Use this" for your wording on ${plain(unapplied)}, or clear it, before submitting. Nothing was sent.` };
        return deps.redraw();
      }
      if (!canSubmit(live.form, live.progress.answers)) {
        const left = live.form.decisions.filter((decision) => !isAnswered(live.progress.answers.get(decision.id))).length;
        notice = { tone: "error", text: `Answer every memory first: ${left} left. Nothing was sent.` };
        return deps.redraw();
      }
      await submit(
        live.item.title,
        askKey(live.item.pending!),
        { action: "answer_decisions", taskId: target.taskId, reviewId: target.reviewId, revisionHash: target.revisionHash, answers: answersToSend(live.form, live.progress.answers) },
        () => forms.delete(target.reviewId),
      );
    },
    formDismiss: async (target) => {
      if (answering !== null) return;
      const live = liveForm(target, "dismiss it");
      if (!live) return;
      await submit(
        live.item.title,
        askKey(live.item.pending!),
        { action: "dismiss_decisions", taskId: target.taskId, reviewId: target.reviewId, revisionHash: target.revisionHash },
        () => forms.delete(target.reviewId),
      );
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
    fixCount: (target, delta) => {
      if (fixRunning !== null) return;
      const fix = offeredFix(itemOf(target.taskId), target);
      if (!fix) return fixGone(target.taskId);
      // `grantCount` keeps the count inside the range the daemon offered, so it never leaves 1 to max.
      fixCounts.set(target.requestId, grantCount(fix, grantCount(fix, fixCounts.get(target.requestId)) + delta));
      deps.redraw();
    },
    fixAsk: async (target) => {
      if (fixRunning !== null) return;
      const fix = offeredFix(itemOf(target.taskId), target);
      if (!fix) return fixGone(target.taskId);
      // A fix with a confirmation asks before it sends; backing out (`fixCancel`) sends nothing.
      if (fix.confirmation) {
        fixConfirming = target.requestId;
        fixPhrase = "";
        notice = null;
        return deps.redraw();
      }
      await runFix(target, "");
    },
    fixCancel: () => {
      fixConfirming = null;
      fixPhrase = "";
      deps.redraw();
    },
    setFixPhrase: (text) => {
      // No redraw, as with the composer: the field already shows what was typed.
      fixPhrase = text;
    },
    // The button passes none: what was typed lives here, because typing does not redraw the button.
    fixRun: (target, phrase) => runFix(target, phrase ?? fixPhrase),
    dismissNotice: () => {
      notice = null;
      deps.redraw();
    },
    runRetro: (target) => runRetro(target),
    dismissRetro: (taskId) => {
      if (retroNotes.delete(taskId)) deps.redraw();
    },
    retroCommand: async () => {
      if (!shortcuts) return { kind: "refused", text: "Mission Control's Headless mode is off, so a retro cannot run from here." };
      const followed = chat;
      if (followed) {
        // The worker being followed, as the person sees it: the retro goes to it and nothing else.
        void runRetro({ taskId: followed.taskId, title: followed.title });
        return { kind: "started", target: { taskId: followed.taskId, title: followed.title } };
      }
      // Read the list now, so a command typed the moment the pane opened lists what is there.
      if (!(await freshSections())) return { kind: "refused", text: NOT_READ };
      sheet = false;
      picking = true;
      deps.redraw();
      return { kind: "picker" };
    },
    closeRetroPicker: () => {
      if (!picking) return;
      picking = false;
      deps.redraw();
    },
    picking: () => picking,
    setShortcuts: (on) => {
      if (!applyShortcuts(on)) return;
      regroup();
      deps.redraw();
    },
    setChords: (next) => {
      chords = next;
      deps.redraw();
    },
    toggleSheet: () => {
      sheet = !sheet;
      deps.redraw();
      return sheet;
    },
    toList: () => {
      if (!shortcuts || (chat === null && !sheet && !picking)) return false;
      sheet = false;
      picking = false;
      leaveChat();
      notice = null;
      deps.redraw();
      return true;
    },
    slot: async (kind, slot) => {
      const current = await freshSections();
      if (!current) return { kind: "refused", text: NOT_READ };
      return slotOutcome(current, kind, slot);
    },
    step: async (delta) => {
      const current = await freshSections();
      if (!current) return { kind: "refused", text: NOT_READ };
      return stepOutcome(current, chat?.taskId ?? null, delta);
    },
    // A direct read, as a pane action's own: the poll's `now()` does nothing while a read that began before the change is still in flight.
    refresh: () => {
      if (shown && !stopped) void readNow();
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

/** What a shortcut says when the daemon has not answered a list read yet. */
export const NOT_READ = "Mission Control has not answered yet, so there is nothing to open. Try again in a moment.";

const KIND_WORDS = {
  session: { noun: "running session", many: (n: number) => (n === 1 ? "1 is running" : `${n} are running`) },
  resident: { noun: "resident", many: (n: number) => (n === 1 ? "1 is looping" : `${n} are looping`) },
} as const;

function numberedOf(sections: InboxSections, kind: "session" | "resident"): FollowTarget[] {
  return kind === "session"
    ? sections.numbered.sessions.map((item) => ({ taskId: item.taskId, title: item.title }))
    : sections.numbered.residents.map((run) => ({ taskId: run.taskId, title: run.name }));
}

/** Session (or resident) `slot`, from 1, in the numbering the cards show. Pure. */
export function slotOutcome(sections: InboxSections, kind: "session" | "resident", slot: number): JumpOutcome {
  const list = numberedOf(sections, kind);
  const target = list[slot - 1];
  if (target) return { kind: "follow", target };
  const words = KIND_WORDS[kind];
  return { kind: "refused", text: list.length === 0 ? `No ${words.noun}s right now.` : `No ${words.noun} ${slot}: ${words.many(list.length)}.` };
}

/**
 * The next or previous of whatever `followed` is, a session or a resident, wrapping at either end.
 * Something followed that has left the numbering (it finished) steps from the end it would wrap to.
 * Nothing followed starts on the sessions. Pure.
 */
export function stepOutcome(sections: InboxSections, followed: string | null, delta: 1 | -1): JumpOutcome {
  const kind = followed !== null && sections.numbered.residents.some((run) => run.taskId === followed) ? "resident" : "session";
  const list = numberedOf(sections, kind);
  if (list.length === 0) return { kind: "refused", text: `No ${KIND_WORDS[kind].noun}s right now.` };
  const at = followed === null ? -1 : list.findIndex((target) => target.taskId === followed);
  const next = at === -1 ? (delta === 1 ? 0 : list.length - 1) : (at + delta + list.length) % list.length;
  return { kind: "follow", target: list[next]! };
}
