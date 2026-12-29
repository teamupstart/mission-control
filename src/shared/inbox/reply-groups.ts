// Focused Inbox Phase 3: pure conversation grouping, bounded snapshot tokens, and deterministic
// local conversation summaries for visible unread voice Replies.
//
// Browser-safe and React-free, so the daemon (`ReplyManager`, `inbox-figures.ts`) and dashboard
// (`foldAttention`, `inboxSplitEntries`, `ReplyCard`) compute identical group membership, counts,
// and snapshot tokens with zero transcript scanning and no durable aggregate table.

import { reportAuthorLabel } from "../reports.ts";
import {
  REPLY_DELIVERY_REASON_LABELS,
  VOICE_REPLY_READ_BATCH_LIMIT,
  replyTitle,
  type ReplyDeliveryReason,
  type VoiceReplyItem,
} from "../voice-replies.ts";
import { inboxCategoryOn, type InboxCategories } from "./categories.ts";
import {
  buildInboxWrittenPreview,
  classifyInboxOutcomeTone,
  inboxListPreview,
  inboxListSnippet,
  type InboxOutcomeTone,
  type InboxPreviewReference,
  type InboxWrittenPreview,
} from "./preview.ts";
import type { InboxWrittenDetail } from "./written-detail.ts";

// ---- Pure JS SHA-256 (FIPS 180-4) so snapshot tokens are identical in Node and browsers ----

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input: string): string {
  const data = new TextEncoder().encode(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hi = Math.floor(bitLen / 0x1_0000_0000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

// ---- Grouping identity and bounded snapshot tokens ----

/** Prefix for stable Inbox card keys representing grouped Replies (distinct from source request IDs). */
export const VOICE_REPLY_GROUP_CARD_PREFIX = "voice-reply-group:";

/**
 * Whether a Reply carries a verified opaque conversation continuity key (`conv:<hash>` from
 * `ReplyManager`). Uncertain, legacy, or per-request (`req:`) keys never merge across requests.
 */
export function isVerifiedReplyConversationKey(key: string | null | undefined): key is string {
  return typeof key === "string" && key.startsWith("conv:") && key.length > 5 && !/\s/.test(key) && !key.includes("\u0000");
}

/**
 * Opaque grouping key for one visible Reply under Focused Inbox.
 *
 * Verified continuity keys (`conv:<hash>`) partition into one conversation card. Any Reply with
 * uncertain or legacy identity is isolated under `reply:<id>` so it never merges with another row.
 */
export function voiceReplyGroupKey(reply: Pick<VoiceReplyItem, "id" | "conversationKey">): string {
  return isVerifiedReplyConversationKey(reply.conversationKey)
    ? reply.conversationKey
    : `reply:${reply.id}`;
}

/** Stable Inbox list/selection key for a Reply group, always distinct from any source `reply.id`. */
export function voiceReplyGroupCardKey(groupKey: string): string {
  return `${VOICE_REPLY_GROUP_CARD_PREFIX}${groupKey}`;
}

/** Stable identity and action-version fields captured for each Reply in a read-batch snapshot. */
export interface ReplySnapshotMember {
  id: string;
  sessionId: string;
  conversationKey?: string;
  author: { key: string };
  filedAt: number;
  followUpTaskId: string | null;
  truncated: boolean;
  text: string;
}

/**
 * Deterministic, bounded snapshot token (`v1:<64-hex>`) over an explicit captured subset of Replies.
 *
 * Recomputed identically on the browser when capturing Mark N read and on the server when validating
 * `POST /api/voice/replies/read-batch` for that named subset (independent of any newly arrived
 * members outside the captured subset). Changes whenever a captured member's identity, group,
 * filing timestamp, action protection (`followUpTaskId`), or retained text length changes.
 */
export function replyBatchSnapshotToken(
  groupKey: string,
  members: readonly ReplySnapshotMember[],
): string {
  const canonical = [...members]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((m) => [
      m.id,
      m.sessionId,
      voiceReplyGroupKey(m),
      m.author.key,
      m.filedAt,
      m.followUpTaskId ?? "",
      m.truncated ? 1 : 0,
      m.text.length,
    ]);
  return `v1:${sha256Hex(JSON.stringify(["v1", groupKey, canonical]))}`;
}

/** Split an explicit captured member list into at-most-1,000 request chunks with per-chunk tokens. */
export function chunkReplyBatch<T extends ReplySnapshotMember>(
  groupKey: string,
  members: readonly T[],
  limit = VOICE_REPLY_READ_BATCH_LIMIT,
): Array<{ ids: string[]; members: T[]; groupKey: string; snapshotToken: string }> {
  const deduped: T[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    deduped.push(member);
  }
  const chunks: Array<{ ids: string[]; members: T[]; groupKey: string; snapshotToken: string }> = [];
  const batchSize = Math.max(1, Math.min(limit, VOICE_REPLY_READ_BATCH_LIMIT));
  for (let start = 0; start < deduped.length; start += batchSize) {
    const slice = deduped.slice(start, start + batchSize);
    chunks.push({
      ids: slice.map((item) => item.id),
      members: slice,
      groupKey,
      snapshotToken: replyBatchSnapshotToken(groupKey, slice),
    });
  }
  return chunks;
}

// ---- Visible standalone projection (shared by fold, daemon figures, Phase 4 & Phase 5) ----

export interface VisibleReplyGroup {
  /** Opaque group identity (`conv:<hash>` or isolated `reply:<id>`). */
  groupKey: string;
  /** Stable Inbox card key (`voice-reply-group:<groupKey>`), distinct from source request IDs. */
  cardKey: string;
  /** True when members share a verified opaque conversation key. */
  verifiedConversation: boolean;
  /** Session ID of the latest unread member in this group. */
  sessionId: string;
  /** Speaker source key of the latest unread member. */
  speakerKey: string;
  /** Human-readable author label from the latest unread member. */
  authorName: string;
  /** Ordered unread originals in filing order (`filedAt` ascending, tie-broken by `id`). */
  replies: readonly VoiceReplyItem[];
  /** Oldest unread timestamp, used to order cards in the Inbox. */
  oldestFiledAt: number;
  /** Latest unread timestamp, led with in the local summary. */
  latestFiledAt: number;
  /** Snapshot token over all currently visible members in this group. */
  snapshotToken: string;
}

export interface ProjectReplyGroupsInput {
  voiceReplies?: readonly VoiceReplyItem[];
  mutedReplySpeakers?: ReadonlySet<string>;
  categories?: InboxCategories;
  /** Phase 4 seam: Reply IDs paired with visible Reports are removed before standalone grouping. */
  pairedReplyIds?: ReadonlySet<string>;
  /** Optional retention cutoff timestamp (`filedAt <= replyExpiresBefore` is excluded). */
  replyExpiresBefore?: number;
}

/** Replies in the order they were filed, oldest first. */
export const byFilingOrder = (a: VoiceReplyItem, b: VoiceReplyItem): number =>
  a.filedAt - b.filedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Filter unread voice Replies by the single shared visibility rule: Replies category, muted
 * speakers, paired extras (Phase 4 seam), expiry cutoff, and duplicate IDs.
 */
export function filterVisibleReplies(input: ProjectReplyGroupsInput): VoiceReplyItem[] {
  if (!inboxCategoryOn(input.categories, "replies")) return [];
  const raw = input.voiceReplies;
  if (!raw?.length) return [];

  const seenIds = new Set<string>();
  const visible: VoiceReplyItem[] = [];
  for (const reply of raw) {
    if (!reply.id || seenIds.has(reply.id)) continue;
    seenIds.add(reply.id);
    if (input.mutedReplySpeakers?.has(reply.author.key)) continue;
    if (input.pairedReplyIds?.has(reply.id)) continue;
    if (input.replyExpiresBefore !== undefined && reply.filedAt <= input.replyExpiresBefore) continue;
    visible.push(reply);
  }
  return visible;
}

/**
 * Pure projection over the currently visible standalone unread Replies.
 *
 * Filters category visibility, speaker mutes, paired extras (Phase 4 seam), expiry cutoffs, and
 * duplicate IDs BEFORE partitioning by verified opaque conversation key (isolating uncertain
 * history per request). Orders requests in filing order with ID tie-breaks, and orders cards by
 * oldest unread with deterministic ID and group-key tie-breaks.
 */
export function projectVisibleReplyGroups(input: ProjectReplyGroupsInput): VisibleReplyGroup[] {
  const visible = filterVisibleReplies(input);
  if (visible.length === 0) return [];

  const buckets = new Map<string, VoiceReplyItem[]>();
  for (const reply of visible) {
    const key = voiceReplyGroupKey(reply);
    const list = buckets.get(key);
    if (list) list.push(reply);
    else buckets.set(key, [reply]);
  }

  const groups: VisibleReplyGroup[] = [];
  for (const [groupKey, members] of buckets.entries()) {
    const ordered = [...members].sort(byFilingOrder);
    const oldest = ordered[0]!;
    const newest = ordered[ordered.length - 1]!;
    groups.push({
      groupKey,
      cardKey: voiceReplyGroupCardKey(groupKey),
      verifiedConversation: isVerifiedReplyConversationKey(newest.conversationKey),
      sessionId: newest.sessionId,
      speakerKey: newest.author.key,
      authorName: reportAuthorLabel(newest.author),
      replies: ordered,
      oldestFiledAt: oldest.filedAt,
      latestFiledAt: newest.filedAt,
      snapshotToken: replyBatchSnapshotToken(groupKey, ordered),
    });
  }

  groups.sort(
    (a, b) =>
      byFilingOrder(a.replies[0]!, b.replies[0]!)
      || (a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0),
  );
  return groups;
}

// ---- Deterministic local conversation summary ----

export interface ReplyGroupTimelineEntry {
  reply: VoiceReplyItem;
  /** 1-based ordinal in chronological filing order (1 = oldest, N = latest). */
  ordinal: number;
  role: "earlier" | "latest";
  headline: string;
  lead: string;
  tone: InboxOutcomeTone;
  preview: InboxWrittenPreview;
  deliveryReasonLabel: string | null;
}

export interface ReplyGroupCaveat {
  replyId: string;
  ordinal: number;
  filedAt: number;
  kind: "exception" | "unresolved" | "delivery-reason" | "truncated";
  text: string;
}

export type ReplyGroupReference = InboxPreviewReference & {
  sourceReplyId: string;
  sourceOrdinal: number;
  filedAt: number;
};

export interface ReplyGroupLocalSummary {
  count: number;
  detail: InboxWrittenDetail;
  latest: ReplyGroupTimelineEntry;
  earlier: readonly ReplyGroupTimelineEntry[];
  /** Explicit ordered caveats/unresolved points linked to their originating Reply. */
  caveats: readonly ReplyGroupCaveat[];
  /** Actionable links and file paths retained directly from the originals. */
  references: readonly ReplyGroupReference[];
  /** True when earlier and later originals report opposing outcomes (e.g. blocked then fixed, or passed then failed). */
  hasConflictingStatements: boolean;
  /** Neutral explanation when conflicting statements appear; never claims resolution without evidence. */
  conflictNote: string | null;
  /** Single-line title for the Inbox list row (leads with the latest outcome). */
  listTitle: string;
  /** Compact single-line preview for the Inbox list row distinguishing Earlier and Latest. */
  listPreview: string | null;
}

function clampSingleLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars - 1);
  const space = slice.lastIndexOf(" ");
  const cut = space > Math.floor(maxChars * 0.55) ? slice.slice(0, space) : slice;
  return `${cut.replace(/[.,;:\s]+$/, "")}…`;
}

function deliveryReasonLabel(reason: ReplyDeliveryReason | null | undefined): string | null {
  return reason ? REPLY_DELIVERY_REASON_LABELS[reason] : null;
}

/**
 * Build an immediately available deterministic local summary from the written originals in one
 * conversation group. Leads with the latest outcome and time, keeps earlier evidence, unresolved
 * points, source-linked exceptions, delivery reasons, and conflicting statements explicit, and
 * never manufactures resolution or hides a correction. With `asWritten` (`report-briefs`) a lone
 * reply's list row opens with its own text; a conversation of several reads the same either way.
 */
export function buildReplyGroupLocalSummary(
  replies: readonly VoiceReplyItem[],
  detail: InboxWrittenDetail,
  asWritten: boolean,
): ReplyGroupLocalSummary {
  const ordered = [...replies].sort(byFilingOrder);
  if (ordered.length === 0) {
    throw new Error("buildReplyGroupLocalSummary requires at least one reply");
  }

  const entries: ReplyGroupTimelineEntry[] = ordered.map((reply, index) => {
    const preview = buildInboxWrittenPreview(reply.text, detail);
    const headline = preview.headline || replyTitle(reply.text);
    const lead = preview.lead || headline;
    return {
      reply,
      ordinal: index + 1,
      role: index === ordered.length - 1 ? "latest" : "earlier",
      headline,
      lead,
      tone: classifyInboxOutcomeTone(reply.text),
      preview,
      deliveryReasonLabel: deliveryReasonLabel(reply.deliveryReason),
    };
  });

  const latest = entries[entries.length - 1]!;
  const earlier = entries.slice(0, -1);

  const caveats: ReplyGroupCaveat[] = [];
  const seenCaveatKeys = new Set<string>();
  const pushCaveat = (caveat: ReplyGroupCaveat) => {
    const key = `${caveat.replyId}|${caveat.kind}|${caveat.text.toLowerCase()}`;
    if (seenCaveatKeys.has(key)) return;
    seenCaveatKeys.add(key);
    caveats.push(caveat);
  };

  for (const entry of entries) {
    for (const ex of entry.preview.exceptions) {
      pushCaveat({
        replyId: entry.reply.id,
        ordinal: entry.ordinal,
        filedAt: entry.reply.filedAt,
        kind: "exception",
        text: ex,
      });
    }
    // An earlier reply whose own lead reported a blocker/failure stays visible as an unresolved
    // source-linked point even when a later reply reports progress.
    if (entry.role === "earlier" && (entry.tone === "failure" || entry.tone === "mixed")) {
      pushCaveat({
        replyId: entry.reply.id,
        ordinal: entry.ordinal,
        filedAt: entry.reply.filedAt,
        kind: "unresolved",
        text: entry.headline,
      });
    }
    if (entry.deliveryReasonLabel) {
      pushCaveat({
        replyId: entry.reply.id,
        ordinal: entry.ordinal,
        filedAt: entry.reply.filedAt,
        kind: "delivery-reason",
        text: entry.deliveryReasonLabel,
      });
    }
    if (entry.reply.truncated) {
      pushCaveat({
        replyId: entry.reply.id,
        ordinal: entry.ordinal,
        filedAt: entry.reply.filedAt,
        kind: "truncated",
        text: "Stored reply was truncated at 64 KiB; the rest is in the conversation.",
      });
    }
  }

  const references: ReplyGroupReference[] = [];
  const seenRefs = new Set<string>();
  // Walk newest-first for reference priority, then keep chronological source metadata.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    for (const ref of entry.preview.references) {
      const key = ref.kind === "url" ? `url:${ref.href}` : `path:${ref.label}`;
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      references.push({
        ...ref,
        sourceReplyId: entry.reply.id,
        sourceOrdinal: entry.ordinal,
        filedAt: entry.reply.filedAt,
      });
    }
  }

  // Conflicting outcomes: an earlier failure/mixed followed by a positive latest, OR an earlier
  // positive followed by a failure/mixed latest. Never claim resolution without evidence.
  const earlierHasFailure = earlier.some((e) => e.tone === "failure" || e.tone === "mixed");
  const earlierHasPositive = earlier.some((e) => e.tone === "positive");
  const latestIsPositive = latest.tone === "positive";
  const latestHasFailure = latest.tone === "failure" || latest.tone === "mixed";
  const hasConflictingStatements =
    (earlierHasFailure && latestIsPositive)
    || (earlierHasPositive && latestHasFailure);
  const conflictNote = hasConflictingStatements
    ? (earlierHasFailure && latestIsPositive
        ? "An earlier update reported a blocker or failure and a later update reported progress. Review the timestamped sequence to confirm whether it was resolved."
        : "Earlier and later updates report conflicting outcomes. Review the timestamped originals below.")
    : null;

  const listTitle = replyTitle(latest.reply.text);
  let listPreview: string | null;
  if (entries.length === 1) {
    listPreview = (asWritten ? inboxListSnippet : inboxListPreview)(latest.reply.text, detail, listTitle);
  } else {
    const maxLen = detail === "concise" ? 140 : 210;
    const prev = earlier[earlier.length - 1]!;
    const materialCaveat = caveats.find((c) => c.kind === "exception" || c.kind === "unresolved");
    const earlierSnippet = clampSingleLine(prev.headline, Math.floor(maxLen * 0.45));
    const latestSnippet = clampSingleLine(latest.headline, Math.floor(maxLen * 0.45));
    if (materialCaveat && !latestSnippet.toLowerCase().includes(materialCaveat.text.slice(0, 24).toLowerCase())) {
      const caveatPart = clampSingleLine(materialCaveat.text, Math.floor(maxLen * 0.5));
      listPreview = clampSingleLine(`Earlier: ${earlierSnippet} · Note (#${materialCaveat.ordinal}): ${caveatPart}`, maxLen);
    } else {
      listPreview = clampSingleLine(`Earlier: ${earlierSnippet} · Latest: ${latestSnippet}`, maxLen);
    }
  }

  return {
    count: entries.length,
    detail,
    latest,
    earlier,
    caveats,
    references,
    hasConflictingStatements,
    conflictNote,
    listTitle,
    listPreview,
  };
}
