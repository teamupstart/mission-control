import { parseReviewEnvelope } from "@shared/review-message-envelope.ts";
import { parseRequestLine } from "@shared/voice-direct-answers.ts";
import { practiceAnsweredText, VOICE_PRACTICE_INTENT_PREFIX, type VoicePracticeRole } from "@shared/voice-practice.ts";

/**
 * What the voice practice agent says, kept apart from the protocol runner (`agent.ts`) so a
 * test can read every reply without starting a process.
 *
 * Nothing here calls a model. Every reply is a fixed sentence chosen from the words the
 * operator said, so the practice spends no tokens and always answers the same way.
 */

/** The role and call sign a practice prompt declares, from anywhere in turn one. */
export function practiceIdentity(prompt: string): { role: VoicePracticeRole; name: string } | null {
  const at = prompt.indexOf(VOICE_PRACTICE_INTENT_PREFIX);
  if (at < 0) return null;
  const rest = prompt.slice(at);
  const role = /^role=(agent|absent)$/mu.exec(rest)?.[1];
  if (role !== "agent" && role !== "absent") return null;
  const name = /^name=([^\n]{1,40})$/mu.exec(rest)?.[1]?.trim() || (role === "agent" ? "Echo" : "Nova");
  return { role, name };
}

/** One delivered operator turn, read apart: their words, a direct-answer request and an answer. */
export interface PracticeTurn {
  words: string;
  /** The `spoken_reply` request id the turn's last paragraph carries, if any. */
  requestId: string | null;
  /** True when the turn is an answer to a question this agent asked. */
  answer: boolean;
}

/**
 * Read a delivered turn. A spoken message arrives as the operator's words, then notes such as
 * the open-questions list, each after a blank line, then the request line. Only the words count.
 */
export function readPracticeTurn(text: string): PracticeTurn {
  const request = parseRequestLine(text);
  const body = request ? request.words : text;
  // An answer to a filed question arrives under the review envelope's marker line
  // (`wrapReviewEnvelope`), above the text `asyncInputAnswer` (shared/async-input.ts) writes.
  const envelope = parseReviewEnvelope(body);
  const inner = envelope?.kind === "answer" ? envelope.rest : body;
  const answer = envelope?.kind === "answer" || /^Mission Control answer to question\b/u.test(inner.trimStart());
  const words = (answer ? inner : inner.split(/\n\s*\n/u)[0] ?? "").trim();
  return { words, requestId: request?.requestId ?? null, answer };
}

/** Whether the operator asked this agent to ask them something. */
export function asksForQuestion(words: string): boolean {
  return /\bask\s+me\b/iu.test(words) || /\b(?:a|your)\s+question\b/iu.test(words);
}

/** Whether the words are a question, so the reply can say it is an answer. */
function isQuestion(words: string): boolean {
  return /\?\s*$/u.test(words) || /^(?:who|what|when|where|why|how|which|is|are|can|could|do|does|did|will|would|should)\b/iu.test(words);
}

/** The greeting each agent opens with. */
export function greeting(identity: { role: VoicePracticeRole; name: string }): string {
  return identity.role === "agent"
    ? `Hi, I'm ${identity.name}, the voice practice agent. I'm scripted: no model runs and nothing I say costs tokens. ` +
      `Start a message with "${identity.name}" and I'll get it.`
    : `Hi, I'm ${identity.name}. I'm stopping now so you can practise rescuing a message sent to an agent that isn't running.`;
}

/** The written reply to an ordinary message, and the short takeaway Mission Control may speak. */
export function replyTo(words: string): { written: string; takeaway: string } {
  const quoted = words.length > 160 ? `${words.slice(0, 157)}...` : words;
  if (!quoted) return { written: "I got an empty message.", takeaway: "I got an empty message." };
  if (isQuestion(words)) {
    const takeaway = "Good question. I'm a practice agent, so my answer is always forty-two.";
    return { written: `You asked: "${quoted}"\n\n${takeaway}`, takeaway };
  }
  return { written: `I heard: "${quoted}"`, takeaway: `I heard: ${quoted}` };
}

/** The question the agent files when asked, through the real `request_input` tool. */
export const PRACTICE_QUESTION = {
  question: "Which colour should the practice button be?",
  context: "This is a practice question from the voice practice agent. With this question selected, " +
    "say \"option B\", or choose Blue below and submit. Nothing changes when you answer.",
  options: [
    { label: "Red", detail: "Option A. Warm, and easy to spot." },
    { label: "Blue", detail: "Option B. Calm, and the one the practice asks you to say.", recommended: true },
  ],
} as const;

/** What the agent says once its question is answered, given the answer text it received. */
export function answeredReply(answer: string): string {
  // The selections follow `Answered:` (`decisionLead`); the question's own text comes before it.
  const lead = answer.lastIndexOf("Answered:");
  const selection = lead >= 0 ? answer.slice(lead) : answer;
  const picked = /\bblue\b/iu.test(selection) ? "Blue" : /\bred\b/iu.test(selection) ? "Red" : null;
  return practiceAnsweredText(picked);
}

/** What the agent says once its question is filed and waits in the inbox. */
export const PRACTICE_QUESTION_FILED = "I asked you a question. It's open in your inbox: say \"option B\", or choose Blue and submit.";

/** The receipt line a `spoken_reply` result asks to be appended, if it asks for one. */
export function receiptLine(toolText: string): string | null {
  return /add a blank line and this final line: (.+)$/mu.exec(toolText)?.[1]?.trim() ?? null;
}
