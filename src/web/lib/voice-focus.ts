import { useEffect, useRef } from "react";
import type { ServerEvent } from "@shared/types.ts";
import { VOICE_FOCUS_REQUEST_TIMEOUT_MS, type VoiceFocusResult } from "@shared/voice-commands.ts";
import type { ComposerFocusOutcome } from "./composer-focus.ts";
import { composerUnavailableSentence } from "@shared/pane.ts";

/**
 * A voice focus in this window ("focus Steve"): open the session's conversation and put the caret
 * at the end of its message box. The daemon chose this window and sent `voice_focus_session`; the
 * window claims the request, moves, and completes it with what happened. See docs/voice.md,
 * "Focus a session by voice".
 */
export type VoiceFocusEvent = Extract<ServerEvent, { type: "voice_focus_session" }>;
export interface VoiceFocusOutcome { result: VoiceFocusResult; reason?: string }

/** What the window knows before it moves anything. */
export interface VoiceFocusBefore {
  /** A dialog or other overlay owns the screen: the operator is in the middle of something. */
  overlayOpen: boolean;
  /** The session as this window has it, or null when it has none by that id. */
  session: { canMessage: boolean; blockReason: string | null } | null;
}

/**
 * The checks made before anything moves. A refusal here leaves the view, the caret and the field
 * exactly as they were, so a phrase heard in that field is typed into it as dictation would have.
 */
export function voiceFocusBefore({ overlayOpen, session }: VoiceFocusBefore): VoiceFocusOutcome | null {
  if (overlayOpen) return { result: "dialog-open" };
  if (!session) return { result: "unavailable" };
  if (!session.canMessage) return { result: "box-unavailable", reason: session.blockReason ?? composerUnavailableSentence("no-pane") };
  return null;
}

/**
 * The result once the view moved: the message box's own report, and whether this page is in front.
 * A page behind another app or browser tab still has the caret in the box, ready for when the
 * operator switches back: that is `background`, and the daemon says where to look.
 */
export function voiceFocusAfter(composer: ComposerFocusOutcome | null, pageInFront: boolean): VoiceFocusOutcome {
  if (!composer) return { result: "unavailable" };
  if (composer.result === "box-unavailable") return composer;
  return { result: pageInFront ? "focused" : "background" };
}

/** Whether a phrase the request carries is removed (the caret moved) or typed back into its field. */
export function voiceFocusKeepsPhrase(outcome: VoiceFocusOutcome): boolean {
  return outcome.result !== "focused" && outcome.result !== "background";
}

export interface VoiceFocusActions {
  overlayOpen(): boolean;
  session(sessionId: string): VoiceFocusBefore["session"];
  /**
   * Go to where `sessionId`'s message box is: the fleet, or the page already showing it (voice
   * practice keeps its own agent's box). False when a leave dialog holds the page: the focus has
   * then stayed, whatever the operator decides in that dialog later, and the phrase is typed back
   * before it renders.
   */
  navigateToFleet(sessionId: string): boolean;
  open(sessionId: string, resident: boolean): void;
  /**
   * Whether `sessionId` is Copilot's, a system resident whose conversation lives in the Copilot
   * console rather than in a session detail. Absent reads as never.
   */
  isCopilot?(sessionId: string): boolean;
  /** Open the Copilot console where it is, instead of moving to the fleet. */
  openCopilot?(): void;
  /** Park a composer focus request for the session and wait for its view's report. */
  focusComposer(sessionId: string): Promise<ComposerFocusOutcome | null>;
  reveal(activate: boolean): void;
  pageInFront(): boolean;
  /**
   * After a reveal that may take focus from another app: whether the page came in front, waiting
   * briefly for the window to report it. The shell raises the app asynchronously, so reading focus
   * the moment the box reports could still find the other app in front.
   */
  frontAfterReveal(): Promise<boolean>;
  /** Remove the phrase's live preview from its field. */
  retract(dictation: NonNullable<VoiceFocusEvent["dictation"]>): void;
  /** Type the final phrase into its field, as dictation would have. */
  typeBack(dictation: NonNullable<VoiceFocusEvent["dictation"]>): void;
  /**
   * Post a receipt. True when the daemon took it, false when it refused (the request is stale or
   * already settled), and `unknown` when no answer came back: the request may or may not have landed.
   */
  receipt(requestId: string, stage: "claim" | "complete", outcome?: VoiceFocusOutcome): Promise<boolean | "unknown">;
}

/**
 * Run one request. A refused claim does nothing at all, even with a phrase: the daemon has already
 * typed it back. Once claimed, the phrase is this window's to settle, removed when the caret moved
 * or typed into its field when it did not, before the request completes.
 */
export async function runVoiceFocus(event: VoiceFocusEvent, actions: VoiceFocusActions): Promise<VoiceFocusOutcome | null> {
  const phrase = event.dictation;
  // A claim is idempotent, so one whose answer was lost is simply asked again.
  let claim = await actions.receipt(event.requestId, "claim");
  let uncertain = false;
  for (let attempt = 1; claim === "unknown" && attempt < CLAIM_ATTEMPTS; attempt++) {
    uncertain = true;
    claim = await actions.receipt(event.requestId, "claim");
  }
  if (claim !== true) {
    // A refusal after a lost answer can mean the daemon took the claim and the request was then
    // replaced: the daemon then leaves the phrase to this window. When no answer ever came, whether
    // it holds the claim is unknowable. Either way the phrase is typed back here. If the daemon
    // never saw the claim it types it back too, and the editor applies a phrase's final only once.
    // A plain refusal, with every answer heard, means the daemon kept the phrase and typed it back.
    if (phrase && (claim === "unknown" || uncertain)) actions.typeBack(phrase);
    return null;
  }
  // The phrase is settled before the completion is posted, and the completion is not awaited: the
  // window's next request waits only for this one's phrase, never for a slow acknowledgement that
  // could outlast its own claim window.
  const finish = (outcome: VoiceFocusOutcome) => {
    if (phrase && voiceFocusKeepsPhrase(outcome)) actions.typeBack(phrase);
    void actions.receipt(event.requestId, "complete", outcome);
    return outcome;
  };
  const refused = voiceFocusBefore({ overlayOpen: actions.overlayOpen(), session: actions.session(event.sessionId) });
  if (refused) return finish(refused);
  // The preview goes while its field still holds the caret. Should the move fail, the final is typed back.
  if (phrase) actions.retract(phrase);
  // Only "Bring Mission Control forward" raises the app. Without it nothing is raised.
  if (event.activate) actions.reveal(true);
  if (actions.isCopilot?.(event.sessionId) && actions.openCopilot) {
    // Copilot's conversation is the console on every page: open it here, without navigating.
    actions.openCopilot();
  } else {
    if (!actions.navigateToFleet(event.sessionId)) return finish({ result: "stayed" });
    actions.open(event.sessionId, event.resident);
  }
  const composer = await actions.focusComposer(event.sessionId);
  const front = event.activate && composer?.result === "focused" ? await actions.frontAfterReveal() : actions.pageInFront();
  return finish(voiceFocusAfter(composer, front));
}

/** Claim attempts while no answer comes back. Each is bounded so all of them fit inside the claim's 5 seconds. */
const CLAIM_ATTEMPTS = 3;
const CLAIM_ATTEMPT_MS = 1500;

async function postFocusReceipt(id: string, stage: "claim" | "complete", outcome?: VoiceFocusOutcome): Promise<boolean | "unknown"> {
  try {
    const response = await fetch(`/api/voice/focus-requests/${encodeURIComponent(id)}/${stage}`, { method: "POST",
      signal: AbortSignal.timeout(stage === "claim" ? CLAIM_ATTEMPT_MS : VOICE_FOCUS_REQUEST_TIMEOUT_MS),
      ...(outcome && { headers: { "content-type": "application/json" }, body: JSON.stringify(outcome) }) });
    if (response.ok) return true;
    console.warn("voice_focus_session", id, stage, response.status);
    // A 4xx is the daemon's answer. Anything else says nothing about whether the request landed.
    return response.status >= 400 && response.status < 500 ? false : "unknown";
  } catch {
    console.warn("voice_focus_session", id, stage, "request failed");
    return "unknown";
  }
}

/**
 * One window's focus requests, run one at a time in arrival order: a newer request waits until the
 * older one has settled its phrase, so a replaced request's words still reach their field. A request
 * that throws does not stop the ones after it. After `stop` (the window left voice), nothing runs.
 */
export function voiceFocusQueue(run: (event: VoiceFocusEvent) => Promise<unknown>): { push(event: VoiceFocusEvent): Promise<void>; stop(): void } {
  let queue = Promise.resolve();
  let stopped = false;
  return {
    push(event) {
      queue = queue.then(() => stopped ? undefined : run(event)).then(() => undefined, () => {
        console.warn("voice_focus_session", event.requestId, "failed");
      });
      return queue;
    },
    stop() { stopped = true; },
  };
}

/** The steps App supplies: what the dashboard knows and does. */
export type VoiceFocusAppActions = Pick<VoiceFocusActions, "overlayOpen" | "session" | "navigateToFleet" | "open" | "reveal" | "isCopilot" | "openCopilot">;

/**
 * App's steps, read when each one runs rather than copied when the event arrived. A request waits
 * on its claim, and a dialog that opens meanwhile must still refuse the move.
 */
export function currentFocusActions(current: () => VoiceFocusAppActions): VoiceFocusAppActions {
  return {
    overlayOpen: () => current().overlayOpen(),
    session: sessionId => current().session(sessionId),
    navigateToFleet: sessionId => current().navigateToFleet(sessionId),
    open: (sessionId, resident) => current().open(sessionId, resident),
    isCopilot: sessionId => current().isCopilot?.(sessionId) ?? false,
    openCopilot: () => current().openCopilot?.(),
    reveal: activate => current().reveal(activate),
  };
}

/** How long the window waits for the message box to report, inside the daemon's own timer. */
const COMPOSER_REPORT_MS = 3500;
/** How long a revealed window may take to come in front. The two waits stay within the claim's 5 seconds. */
export const REVEAL_FRONT_MS = 1000;

const inFront = () => document.hasFocus() && !document.hidden;

/** Resolve true once this page is in front, or with whatever it is at `ms`. */
function frontWithin(ms: number): Promise<boolean> {
  if (inFront()) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = (front: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      resolve(front);
    };
    const check = () => { if (inFront()) done(true); };
    const timer = setTimeout(() => done(inFront()), ms);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
  });
}

/**
 * Serve this window's focus requests, one at a time: a newer request waits until the older one's
 * phrase is removed or typed back, so a replaced request's words still reach their field.
 */
export function useVoiceFocusRequests(windowId: string | undefined,
  actions: Omit<VoiceFocusActions, "receipt" | "retract" | "typeBack" | "pageInFront" | "frontAfterReveal" | "focusComposer"> &
    { requestComposerFocus(sessionId: string, report: (outcome: ComposerFocusOutcome) => void): void }): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    if (!windowId) return;
    const dictation = (phrase: NonNullable<VoiceFocusEvent["dictation"]>) =>
      ({ type: "voice_dictation" as const, windowId, target: phrase.target, text: phrase.text, capture: phrase.capture, interim: false });
    const run = (event: VoiceFocusEvent) => runVoiceFocus(event, {
      ...currentFocusActions(() => actionsRef.current),
      receipt: postFocusReceipt,
      pageInFront: inFront,
      frontAfterReveal: () => frontWithin(REVEAL_FRONT_MS),
      retract: phrase => window.dispatchEvent(new CustomEvent("voice-dictation-retract", { detail: { target: phrase.target, capture: phrase.capture } })),
      typeBack: phrase => window.dispatchEvent(new CustomEvent("voice-dictation", { detail: dictation(phrase) })),
      focusComposer: sessionId => new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), COMPOSER_REPORT_MS);
        actionsRef.current.requestComposerFocus(sessionId, outcome => {
          clearTimeout(timer);
          resolve(outcome);
        });
      }),
    });
    const queue = voiceFocusQueue(run);
    const receive = (event: Event) => {
      const message = (event as CustomEvent<VoiceFocusEvent>).detail;
      if (message.windowId !== windowId) return;
      void queue.push(message);
    };
    window.addEventListener("voice-focus-session", receive);
    return () => {
      queue.stop();
      window.removeEventListener("voice-focus-session", receive);
    };
  }, [windowId]);
}
