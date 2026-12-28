// Reply briefs (`reply-briefs`): how a voice Reply reads in the Inbox once its agent writes the
// summary. Browser-safe and React-free. Nothing here picks sentences out of a reply by their
// wording: a line is the agent's own brief, or the opening of the text it wrote.

import { plainLinkText } from "../inbox-links.ts";
import { replyTitle, type VoiceReplyItem } from "../voice-replies.ts";
import { clampText, inboxListSnippet, LIST_PREVIEW_CHARS } from "./preview.ts";
import type { InboxWrittenDetail } from "./written-detail.ts";

/** A line of the card holds about this many characters. */
const LINE_CHARS = 80;
/** A reply this short is quicker to read than a summary of it with a button under it. */
const SHORT_REPLY_LINES = 8;

/**
 * Whether a lone reply is short enough to show as written even when it has a brief. A conversation
 * of several opens on its newest brief at any length. Counted from the text and never measured on
 * screen, so a card reads the same at every window size.
 */
export function replyIsShort(text: string): boolean {
  let lines = 0;
  for (const line of plainLinkText(text).split(/\r?\n/u)) {
    if (line.trim()) lines += Math.ceil(line.trim().length / LINE_CHARS);
    if (lines > SHORT_REPLY_LINES) return false;
  }
  return true;
}

/** One reply on one line: what its brief says happened, otherwise the first line it wrote. */
export function replyLine(reply: Pick<VoiceReplyItem, "text" | "brief">): string {
  return reply.brief ? plainLinkText(reply.brief.outcome) : replyTitle(reply.text);
}

/**
 * The list row for a conversation's unread replies, oldest first. It leads with the newest reply
 * and what that one needs from the operator. An earlier reply that still asks for something is
 * named as earlier: whether it was settled since is the operator's call, never guessed here.
 */
export function replyRow(
  replies: readonly VoiceReplyItem[],
  detail: InboxWrittenDetail,
): { title: string; preview: string | null } {
  const max = LIST_PREVIEW_CHARS[detail];
  const newest = replies.at(-1)!;
  const earlier = replies.slice(0, -1).reverse();
  const title = clampText(replyLine(newest), max);
  const asked = earlier.find((reply) => reply.brief?.needsYou)?.brief?.needsYou;
  const preview = newest.brief?.needsYou ? `For you: ${newest.brief.needsYou}`
    : newest.brief?.watchOut ? `Watch out: ${newest.brief.watchOut}`
    : asked ? `Earlier, for you: ${asked}`
    : earlier[0] ? `Earlier: ${replyLine(earlier[0])}`
    : newest.brief ? null
    : inboxListSnippet(newest.text, detail, title);
  return { title, preview: preview && clampText(plainLinkText(preview), max) };
}
