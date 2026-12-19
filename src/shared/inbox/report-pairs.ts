// Focused Inbox Phase 4: verified Report-to-Reply pairing, bounded pair snapshot tokens,
// standalone membership revision, and conservative exact-repeat comparison.
//
// Browser-safe and React-free so the daemon (`ReportManager`, `ReplyManager`, `inbox-figures.ts`)
// and dashboard (`foldAttention`, `inboxSplitEntries`, `ReportCard`) compute identical pairing,
// counts, and snapshot validation without copying Reply text into Report storage.

import { isMissionControlNotice, type ReportItem } from "../reports.ts";
import type { VoiceReplyItem } from "../voice-replies.ts";
import {
  isVerifiedReplyConversationKey,
  sha256Hex,
  type VisibleReplyGroup,
} from "./reply-groups.ts";

export interface ConversationIdentityEndpoint {
  /** Opaque conversation key (`conv:...` when verified, or an isolated/unverified fallback). */
  conversationKey: string | null | undefined;
  /** Session id owning this endpoint. */
  sessionId: string;
  /** Non-empty owner/author/caller identity token used only when neither side has a verified key. */
  ownerIdentity: string | null | undefined;
}

/**
 * Single shared continuity predicate over opaque conversation keys and owner identity.
 *
 * When either endpoint carries a verified conversation key (`conv:...`), both must carry the
 * exact same verified key (allowing continuity across adopted/resumed sessions while rejecting
 * resets, replacements, and unverified fallbacks). When neither carries a verified key, both
 * must agree on any present opaque key and share the exact same session and non-empty owner
 * identity.
 *
 * Shared by `reportMatchesReplyIdentity` (fold + joint-read) and `ReplyManager.resolveReportRequest`
 * (server correlation) so link stamping and link pairing always agree.
 */
export function conversationsShareContinuity(
  a: ConversationIdentityEndpoint,
  b: ConversationIdentityEndpoint,
): boolean {
  const keyA = a.conversationKey ?? undefined;
  const keyB = b.conversationKey ?? undefined;
  if (isVerifiedReplyConversationKey(keyA) || isVerifiedReplyConversationKey(keyB)) {
    return isVerifiedReplyConversationKey(keyA) && keyA === keyB;
  }
  if (keyA && keyB && keyA !== keyB) return false;
  if (!a.ownerIdentity || !b.ownerIdentity) return false;
  return a.sessionId === b.sessionId && a.ownerIdentity === b.ownerIdentity;
}

/**
 * Whether a visible Report and a visible unread Reply satisfy verified correlation and identity
 * continuity. Rejects Mission Control notices, unverified links, mismatched request IDs, and
 * cross-conversation / cross-run mismatches.
 */
export function reportMatchesReplyIdentity(
  report: Pick<ReportItem, "sessionId" | "author" | "linkedRequestId" | "linkedConversationKey">,
  reply: Pick<VoiceReplyItem, "id" | "sessionId" | "author" | "conversationKey">,
): boolean {
  if (isMissionControlNotice(report)) return false;
  if (!report.linkedRequestId || report.linkedRequestId !== reply.id) return false;
  return conversationsShareContinuity(
    { conversationKey: report.linkedConversationKey, sessionId: report.sessionId, ownerIdentity: report.author.key },
    { conversationKey: reply.conversationKey, sessionId: reply.sessionId, ownerIdentity: reply.author.key },
  );
}

/**
 * Deterministic bounded snapshot token (`v1:<64-hex>`) over a visible paired Report and Reply,
 * validated server-side by `POST /api/reports/:id/read-with-reply` so a stale replacement,
 * changed membership, or pending follow-up refuses rather than retargeting.
 */
export function reportPairSnapshotToken(
  report: Pick<ReportItem, "id" | "rootId" | "version" | "linkedRequestId" | "linkedConversationKey">,
  reply: Pick<VoiceReplyItem, "id" | "sessionId" | "conversationKey" | "author" | "filedAt" | "followUpTaskId" | "truncated" | "text">,
): string {
  return `v1:${sha256Hex(JSON.stringify([
    "v1:report-pair",
    report.id,
    report.rootId,
    report.version,
    report.linkedRequestId ?? "",
    report.linkedConversationKey ?? "",
    reply.id,
    reply.sessionId,
    reply.conversationKey ?? "",
    reply.author.key,
    reply.filedAt,
    reply.followUpTaskId ?? "",
    reply.truncated ? 1 : 0,
    reply.text.length,
  ]))}`;
}

/**
 * Bounded revision digest over the post-association standalone Reply membership and paired IDs.
 * Changes immediately on any pairing, unpairing, arrival, removal, or protected-action update so
 * downstream consumers (including Phase 5 enrichment) can invalidate derived views reliably.
 */
export function standaloneReplyMembershipRevision(
  groups: readonly Pick<VisibleReplyGroup, "groupKey" | "snapshotToken">[],
  pairedReplyIds: ReadonlySet<string>,
): string {
  const standalone = groups.map((group) => [group.groupKey, group.snapshotToken]);
  const paired = [...pairedReplyIds].sort();
  return `v1:${sha256Hex(JSON.stringify(["v1:reply-membership", standalone, paired]))}`;
}

export interface ReportReplyPairProjection {
  /** Visible paired Reply keyed by the visible Report's `id`. At most one Reply per Report root. */
  pairedReplyByReportId: ReadonlyMap<string, VoiceReplyItem>;
  /** Reply IDs attached to visible Reports, to exclude before standalone Reply grouping. */
  pairedReplyIds: ReadonlySet<string>;
}

/**
 * Pair already-filtered visible Reports with already-filtered visible Replies.
 *
 * Enforces:
 * - At most one visible Report root may claim a given `linkedRequestId`; if two or more visible
 *   roots compete for the same request, neither attaches and the Reply stays standalone.
 * - Identity / conversation continuity (`reportMatchesReplyIdentity`) must hold.
 * - Mission Control notices and reports without verified `linkedRequestId` never attach.
 * - Hidden/muted/read/dismissed Reports and hidden/muted/expired Replies must already be filtered
 *   out by the caller so a hidden Report releases its extra and a hidden Reply contributes nothing.
 */
export function projectReportReplyPairs(input: {
  visibleReports: readonly ReportItem[];
  visibleReplies: readonly VoiceReplyItem[];
}): ReportReplyPairProjection {
  const reportsByRequest = new Map<string, ReportItem[]>();
  for (const report of input.visibleReports) {
    if (!report.linkedRequestId || isMissionControlNotice(report)) continue;
    const list = reportsByRequest.get(report.linkedRequestId);
    if (list) list.push(report);
    else reportsByRequest.set(report.linkedRequestId, [report]);
  }

  const replyById = new Map<string, VoiceReplyItem>();
  for (const reply of input.visibleReplies) {
    if (!reply.id || replyById.has(reply.id)) continue;
    replyById.set(reply.id, reply);
  }

  const pairedReplyByReportId = new Map<string, VoiceReplyItem>();
  const pairedReplyIds = new Set<string>();
  for (const [requestId, candidates] of reportsByRequest.entries()) {
    // Competing roots: separate the original rather than guessing a winner.
    if (candidates.length !== 1) continue;
    const report = candidates[0]!;
    const reply = replyById.get(requestId);
    if (!reply) continue;
    if (!reportMatchesReplyIdentity(report, reply)) continue;
    pairedReplyByReportId.set(report.id, reply);
    pairedReplyIds.add(reply.id);
  }

  return { pairedReplyByReportId, pairedReplyIds };
}

export interface PairedReplyComparison {
  /**
   * - `exact-repeat`: Reply repeats the Report verbatim (collapsed behind `Show original`).
   * - `unique-details`: Reply combines exact Report paragraphs with additional prose paragraphs
   *   (surface `uniqueText` in Additional details with `Show original` for the full original).
   * - `full-original`: Reply is distinct, truncated, structured, or uncertain (keep full original intact).
   */
  kind: "exact-repeat" | "unique-details" | "full-original";
  uniqueText: string | null;
}

const STRUCTURED_MARKDOWN_RE = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})|^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*\||!\[[^\][\n]*\]\(|<img\b|<\/?[a-z][a-z0-9-]*(?:\s[^<>\n]*)?\/?>|\[\^[^[\]\s]+\]/imu;
const CONTEXT_SENSITIVE_BLOCK_RE = /^(?:[ \t]*(?:[-*+]\s+|\d+[.)]\s+|>\s*))/u;

function normalizeProseBlock(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/gu, "\n")
    .split(/\n[ \t]*\n+/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/**
 * Conservatively compare a paired Reply's written text against its Report.
 *
 * Collapses ONLY a provably exact repeat under `Show original`. Truncated replies, replies with a
 * pending follow-up retry, structured Markdown, and any uncertain phrasing stay expanded intact so
 * no caveat, proof link, or qualification is ever hidden.
 */
export function comparePairedReplyToReport(
  report: Pick<ReportItem, "title" | "body">,
  reply: Pick<VoiceReplyItem, "text" | "truncated" | "followUpTaskId">,
): PairedReplyComparison {
  if (reply.truncated || reply.followUpTaskId !== null) {
    return { kind: "full-original", uniqueText: null };
  }
  const normalizedReply = normalizeProseBlock(reply.text);
  if (!normalizedReply) {
    return { kind: "full-original", uniqueText: null };
  }
  const normalizedBody = normalizeProseBlock(report.body);
  const normalizedTitle = normalizeProseBlock(report.title);

  if (STRUCTURED_MARKDOWN_RE.test(reply.text)) {
    return { kind: "full-original", uniqueText: null };
  }

  if (
    normalizedReply === normalizedBody
    || normalizedReply === `${normalizedTitle}\n${normalizedBody}`
    || normalizedReply === `${normalizedTitle}\n\n${normalizedBody}`
    || normalizedReply === `# ${normalizedTitle}\n\n${normalizedBody}`
    || normalizedReply === `## ${normalizedTitle}\n\n${normalizedBody}`
  ) {
    return { kind: "exact-repeat", uniqueText: null };
  }

  const replyParagraphs = splitParagraphs(reply.text);
  if (replyParagraphs.length === 0) {
    return { kind: "full-original", uniqueText: null };
  }

  const reportBodyParagraphs = splitParagraphs(report.body).map(normalizeProseBlock);
  const reportBodySet = new Set(reportBodyParagraphs);
  const titleForms = normalizedTitle
    ? new Set([normalizedTitle, `# ${normalizedTitle}`, `## ${normalizedTitle}`])
    : new Set<string>();

  const uniqueParagraphs: string[] = [];
  let matchedCount = 0;
  let matchedBodyCount = 0;
  let nextBodyIndex = 0;
  let titleMatched = false;
  let outOfOrder = false;

  for (const raw of replyParagraphs) {
    const norm = normalizeProseBlock(raw);
    if (nextBodyIndex === 0 && !titleMatched && titleForms.has(norm)) {
      titleMatched = true;
      matchedCount += 1;
      continue;
    }
    const bodyIndex = reportBodyParagraphs.indexOf(norm, nextBodyIndex);
    if (bodyIndex !== -1) {
      matchedCount += 1;
      matchedBodyCount += 1;
      nextBodyIndex = bodyIndex + 1;
      continue;
    }
    if (reportBodySet.has(norm) || titleForms.has(norm)) {
      outOfOrder = true;
    }
    uniqueParagraphs.push(raw);
  }

  if (outOfOrder) {
    return { kind: "full-original", uniqueText: null };
  }

  if (uniqueParagraphs.length === 0) {
    return matchedBodyCount === reportBodyParagraphs.length
      ? { kind: "exact-repeat", uniqueText: null }
      : { kind: "full-original", uniqueText: null };
  }

  if (
    matchedCount > 0
    && replyParagraphs.every((paragraph) => !CONTEXT_SENSITIVE_BLOCK_RE.test(paragraph))
  ) {
    return { kind: "unique-details", uniqueText: uniqueParagraphs.join("\n\n") };
  }

  return { kind: "full-original", uniqueText: null };
}
