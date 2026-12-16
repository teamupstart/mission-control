import { fromMarkdown } from "mdast-util-from-markdown";
import { speechSafeTopic, spokenSentenceList, spokenWords, SPOKEN_LINE_LIMITS } from "@shared/voice-announcements.ts";
import { conversationNameGuidance } from "./conversation-guidance.ts";

/** Scoped by presence on this input. No harness has to undo a persistent prompt mutation. */
export function conversationGuidance(operatorName: string) {
  return [
    "Push-to-talk conversation. Apply only to this request. The listener cannot see the screen.",
    "Give the actual result in one to three short sentences, 25 words total. Ask one question at a time.",
    "Summarize code, paths, logs and lists in plain language. Offer details on request. Never refer to the screen or transcript.",
    "For work, first call spoken_reply with this request id, kind work and final false.",
    "For each concrete milestone at most once every three minutes, repeat that call with update containing event progress,",
    "a stable lowercase milestone key and spoken set to one <spoken>What changed.</spoken> block. Skip routine checks, repeats and elapsed time.",
    "Write the full answer normally. Add one standalone paragraph <spoken>Words to hear.</spoken> to the final.",
    "Include that line in the exact writtenAnswer you give spoken_reply. Use the same words as your takeaway.",
    "Do not continue conversation mode on later inputs without this guidance.",
    operatorName && conversationNameGuidance(operatorName),
  ].filter(Boolean).join(" ");
}

export function conversationLine(text: string): string | null {
  if (text.length > 400 || spokenWords(text) > SPOKEN_LINE_LIMITS.words ||
    spokenSentenceList(text).length > 3 || !speechSafeTopic(text, SPOKEN_LINE_LIMITS.words) ||
    !/^[\p{L}\p{N}]/u.test(text) || !/[.!?]$/u.test(text) || /["“”\r\n]/u.test(text)) return null;
  return text.trim();
}

/** Only called for the proposed or verified final. Never search for a second usable example. */
export function conversationBlock(text: string): string | null {
  if (text.length > 128_000 || text.match(/<\s*\/?\s*spoken\b/giu)?.length !== 2) return null;
  const block = /^<spoken>([^<>\r\n]+)<\/spoken>[ \t]*\r?$/mu.exec(text);
  if (!block) return null;
  // Markdown ownership matters. A standalone marker in a fenced block, quote, list, or
  // HTML wrapper has no authority. Code in a separate paragraph of the written reply is fine.
  const start = block.index;
  const before = text.slice(0, start).trimEnd();
  if (/(?:^|\n)\s*(?:example|sample|quoted|user|tool)\b[^\n]*$/iu.test(before) || /["“‘']$/u.test(before)) return null;
  // Markdown divides raw HTML into separate blocks at blank lines. A closing wrapper
  // after a paragraph still makes the paragraph part of an embedded example.
  if (/^\s*<\//u.test(text.slice(start + block[0].length)) || /(?:^|\n)<[\w-]+(?: [^>]*)?>$/u.test(before)) return null;
  const line = conversationLine(block[1]!.trim());
  if (!line) return null;
  const tree = fromMarkdown(text);
  return tree.children.some(node => node.type === "paragraph" && node.position?.start.offset === start &&
    node.children.length === 3 && node.children[0]?.type === "html" && node.children[1]?.type === "text" &&
    node.children[2]?.type === "html") ? line : null;
}
