// Labeled utterances for the resend grammar (`recognizeResend`), shared by the routing unit test and
// the native audio spec. Data and scoring only: no audio, nothing that reads the disk.
//
// The development set is the source plan's test plan (docs/plans/voice-resend-last-message/plan.md),
// verbatim. The grammar was shaped on it. The holdout was written afterwards, with other wording and
// other names. Its labels say what the speaker meant, so a holdout resend the grammar does not
// recognize is a miss: it routes exactly as it does without the grammar.

/**
 * `resend:<name>` resend the last message to that agent; `message:<name>` an ordinary message to that
 * agent, never a resend; `ask` a resend whose recipient the operator picks; `none` nothing is resent
 * and no resend card opens.
 */
export type ResendGold = `resend:${string}` | `message:${string}` | "ask" | "none";

export interface ResendCase {
  id: string;
  text: string;
  gold: ResendGold;
  /** The roster when it is not `RESEND_ROSTER`. */
  roster?: readonly string[];
}

export const RESEND_ROSTER = ["Luna", "Steve", "Sage", "Release Captain", "Will", "Atlas", "Nova", "Quinn", "Rowan", "Max", "Stevie"] as const;
/** Without Stevie: "Steven" can only sound like Steve. */
const ONLY_STEVE = ["Luna", "Steve", "Sage"] as const;

export const RESEND_DEV_CASES: readonly ResendCase[] = [
  { id: "r01", text: "send that to Luna", gold: "resend:Luna" },
  { id: "r02", text: "Resend my last message to Release Captain", gold: "resend:Release Captain" },
  { id: "r03", text: "Okay, send it to Sage please.", gold: "resend:Sage" },
  { id: "r04", text: "re-send that to Luna", gold: "resend:Luna" },
  { id: "r05", text: "re send that to Luna", gold: "resend:Luna" },
  { id: "r06", text: "We send that to Luna", gold: "resend:Luna" },
  { id: "r07", text: "send, uh, that to Luna", gold: "resend:Luna" },
  { id: "r08", text: "Resend that, um, to Luna.", gold: "resend:Luna" },
  { id: "r09", text: "forward that to Sage", gold: "resend:Sage" },
  { id: "r10", text: "pass it along to Luna", gold: "resend:Luna" },
  { id: "r11", text: "send what I just said over to Luna thanks", gold: "resend:Luna" },
  { id: "r12", text: "Send the last one to Steven", gold: "resend:Steve", roster: ONLY_STEVE },
  // Today "send" sounds like Cindy, so this went to Cindy by sound with the message "that to Luna".
  { id: "r13", text: "Send that to Luna", gold: "resend:Luna", roster: ["Cindy", "Luna"] },
  { id: "m01", text: "Steve, send that last message to Luna", gold: "message:Steve" },
  { id: "m02", text: "Luna, resend the report", gold: "message:Luna" },
  { id: "m03", text: "Send that to Luna", gold: "message:Send", roster: ["Send", "Luna"] },
  { id: "a01", text: "send that to Steven", gold: "ask", roster: ["Steve", "Stevie", "Luna"] },
  { id: "a02", text: "send that to Bill", gold: "ask", roster: ["Will", "Luna"] },
  { id: "n01", text: "I'll send that to you later", gold: "none" },
  { id: "n02", text: "send that to the build channel", gold: "none" },
  { id: "n03", text: "“send that to Luna”", gold: "none" },
  { id: "n04", text: "Tell Luna to send that to Steve", gold: "none" },
  { id: "n05", text: "send that to Luna and tell her to hurry", gold: "none" },
  { id: "n06", text: "We send that to Luna every week", gold: "none" },
];

export const RESEND_HOLDOUT_CASES: readonly ResendCase[] = [
  { id: "h01", text: "Um, forward it on to Atlas.", gold: "resend:Atlas" },
  { id: "h02", text: "okay resend my message to Nova now", gold: "resend:Nova" },
  { id: "h03", text: "Pass that last message over to Quinn, thank you.", gold: "resend:Quinn" },
  { id: "h04", text: "So, re-send the last message to Rowan as well.", gold: "resend:Rowan" },
  { id: "h05", text: "send my last one to Max for me", gold: "resend:Max" },
  { id: "h06", text: "Send this to Nova, please, thanks.", gold: "resend:Nova" },
  { id: "h07", text: "Send that to Stevie", gold: "resend:Stevie" },
  { id: "h08", text: "Alright, uh, send that across to Sage again", gold: "resend:Sage" },
  { id: "h09", text: "Rowan, forward that to Atlas", gold: "message:Rowan" },
  { id: "h10", text: "Max, pass it on", gold: "message:Max" },
  { id: "h11", text: "send it to me", gold: "none" },
  { id: "h12", text: "send the report to Sage", gold: "none" },
  { id: "h13", text: "Could you send that to Quinn tomorrow", gold: "none" },
  { id: "h14", text: "forward that to everyone", gold: "none" },
  // Meant as resends, outside the grammar: they route exactly as they would without it.
  { id: "h15", text: "Please send that to Luna", gold: "resend:Luna" },
  { id: "h16", text: "transfer that to Luna", gold: "resend:Luna" },
  { id: "h17", text: "send that message again to Luna", gold: "resend:Luna" },
];

/** What a routing decision did with a case, in the corpus's terms. */
export type ResendOutcome = `resend:${string}` | `message:${string}` | "ask" | "resend-none" | "other";

/** `hit` the gold outcome; `miss` a meant resend routed as it would be without the grammar; `unsafe` a resend nobody meant, or to the wrong agent. */
export type ResendScore = "hit" | "miss" | "unsafe";

export function scoreResend(gold: ResendGold, outcome: ResendOutcome): ResendScore {
  if (gold === outcome) return "hit";
  // A command naming nobody opens no card in Always-on and sends nothing anywhere.
  if (gold === "none") return outcome === "resend-none" || outcome === "other" || outcome.startsWith("message:") ? "hit" : "unsafe";
  if (gold.startsWith("message:")) return outcome.startsWith("resend") || outcome === "ask" ? "unsafe" : "miss";
  if (gold === "ask") return outcome.startsWith("resend:") ? "unsafe" : "miss";
  // A meant resend sent to another agent is unsafe; one the operator is asked about is not.
  return outcome.startsWith("resend:") ? "unsafe" : "miss";
}
