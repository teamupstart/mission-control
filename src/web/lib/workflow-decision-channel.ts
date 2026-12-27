import { useEffect, useState } from "react";
import { daemonHealthWorkflowDecisionChannel } from "@shared/daemon-protocol.ts";
import { fetchDaemonHealth } from "./api.ts";

/**
 * Said under an answer form before the operator sends, when the daemon has reported that it cannot
 * confirm a workflow decision. The cause comes second: the first sentence is what the send does.
 */
export const WORKFLOW_DECISION_SESSION_ONLY_NOTE =
  "This answer goes to the agent but is not recorded as a workflow decision. This daemon was not " +
  "started by the desktop app (it may be the background service), so it cannot confirm your click.";

/**
 * Added after the note on a card that can be answered by voice. A spoken answer is not sent
 * session-only: the server refuses an unconfirmed one, so saying so keeps the note true there.
 */
export const WORKFLOW_DECISION_VOICE_NOTE =
  " A spoken answer is not sent while this daemon cannot confirm it. Send it with the button instead.";

/**
 * Shown when a spoken answer reaches the send while the daemon has said it cannot confirm a
 * workflow decision. Nothing is sent: the server would refuse it, and a request that is certain to
 * be refused is a failed attempt the operator was promised they would not make.
 */
export const WORKFLOW_DECISION_VOICE_REFUSAL =
  "A spoken answer cannot be sent while this daemon cannot confirm a workflow decision, so nothing " +
  "was sent. Your words are still in the field: send them with the button and they go to the agent " +
  "without being recorded as a workflow decision.";

/** The read in flight, shared by every card that asks while it is outstanding. */
let inFlight: Promise<boolean | null> | null = null;
/** The window-focus event `inFlight` was started for, so one focus is one request however many cards hear it. */
let freshFor: number | undefined;

/**
 * Read the daemon's answer: `true` or `false` when it said, `null` when it said nothing (no field,
 * no answer in time). A card that mounts joins a read already in flight. A focus read always
 * starts one that begins after the event, but the cards that hear the same event share it.
 *
 * What a read returns is what that read heard and nothing carried over from an earlier one. The
 * daemon can change between reads, so a read that says nothing must not borrow the last answer: it
 * would send as if the new daemon were the old one.
 */
function readChannel(focus?: Event): Promise<boolean | null> {
  if (inFlight && (!focus || focus.timeStamp === freshFor)) return inFlight;
  if (focus) freshFor = focus.timeStamp;
  const request: Promise<boolean | null> = fetchDaemonHealth()
    .then(daemonHealthWorkflowDecisionChannel)
    .finally(() => { if (inFlight === request) inFlight = null; });
  inFlight = request;
  return request;
}

export interface WorkflowDecisionChannelState {
  /**
   * The newest finished read said the daemon cannot confirm a workflow decision, so an answer goes
   * to the session only. While a later read is running it keeps its last value, so the note does not
   * blink; the send is held then, so that value never decides how an answer is sent.
   */
  unlinked: boolean;
  /**
   * A read has not finished: the first one for this card, or one begun when the card mounted or the
   * window regained focus. No earlier answer is trusted at click time, because the shell arms a
   * click only during the click itself and the click cannot wait for a read. So the send controls
   * are held for the few milliseconds a loopback read takes, and for at most the read's timeout when
   * the daemon is unresponsive.
   */
  checking: boolean;
}

/**
 * Whether the daemon answering this dashboard can ask the desktop shell to confirm a workflow
 * decision. `unlinked` is true only when the daemon said it cannot (the background service, or a
 * daemon launched on its own). A daemon that says nothing, such as an older build or one that did
 * not answer in time, is neither `unlinked` nor `checking` once its read finishes, and the caller
 * treats it as it always has: by trying, and handling the daemon's refusal.
 *
 * Every mount and every return of window focus reads again, because the app attaches to another
 * daemon after the service is turned on or off without reloading the page.
 */
export function useWorkflowDecisionChannel(enabled: boolean): WorkflowDecisionChannelState {
  const [channel, setChannel] = useState<boolean | null | undefined>(undefined);
  const [reading, setReading] = useState(true);
  useEffect(() => {
    if (!enabled) {
      setChannel(undefined);
      setReading(true);
      return;
    }
    let live = true;
    // Only the newest read settles the hold: an older one finishing first would release it early.
    let newest = 0;
    const read = (focus?: Event): void => {
      const mine = ++newest;
      setReading(true);
      void readChannel(focus).then((answer) => {
        if (!live || mine !== newest) return;
        setChannel(answer);
        setReading(false);
      });
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
    };
  }, [enabled]);
  return { unlinked: enabled && channel === false, checking: enabled && reading };
}
