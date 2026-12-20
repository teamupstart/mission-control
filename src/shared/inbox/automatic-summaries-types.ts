// Pure, zero-dependency wire types for Focused Inbox Phase 5 automatic Inbox summaries.
// Kept separate from `automatic-summaries.ts` so `@shared/types.ts` never pulls Markdown
// parsing libraries (`unified`, `remark-parse`, `remark-gfm`) into server-only import graphs.

import type { InboxWrittenDetail } from "./written-detail.ts";

/** Automatic summaries default ON while `focused-inbox` is enabled unless explicitly opted out. */
export const DEFAULT_INBOX_AUTOMATIC_SUMMARIES = true;

/** Bounded, content-free reasons why a conversation group stays on the deterministic Local preview. */
export const INBOX_SUMMARY_FALLBACK_REASONS = [
  "disabled",
  "too-few",
  "pre-activation",
  "unverified-provider",
  "mixed-providers",
  "provider-unavailable",
  "isolation-unproven",
  "budget-exceeded",
  "truncated-source",
  "non-plain-text",
  "sensitive-payload",
  "validation-rejected",
  "conflicting-evidence",
  "model-failed",
  "pending",
] as const;

export type InboxSummaryFallbackReason = (typeof INBOX_SUMMARY_FALLBACK_REASONS)[number];

/** Safe URL or file-path reference retained directly from an original Reply. */
export type InboxSummaryReference =
  | { kind: "url"; label: string; href: string }
  | { kind: "path"; label: string };

export interface InboxSummarySelectionItem {
  /** Originating Reply request id. */
  replyId: string;
  /** 1-based ordinal in the FULL visible group (including any older local-only replies). */
  replyOrdinal: number;
  /** 1-based paragraph ordinal inside that Reply's sanitized plain-text body. */
  paragraphOrdinal: number;
  /** Exact verbatim paragraph text matched against the daemon's original Reply. */
  text: string;
  /** Source-order role computed by the daemon (`earlier` vs `latest`). */
  role: "earlier" | "latest";
  /** Original Reply filing timestamp supplied by the daemon. */
  filedAt: number;
  /** Actionable links and paths retained directly from the original Reply by the daemon. */
  references: readonly InboxSummaryReference[];
}

export interface InboxReplyGroupSummary {
  /** Opaque conversation group key (`conv:<hash>`). */
  groupKey: string;
  /** Snapshot token of the FULL visible group at validation time. */
  snapshotToken: string;
  /** Monotonic daemon summary generation; browser rejects stale frames. */
  generation: number;
  /** Written detail revision active when this summary was accepted. */
  detail: InboxWrittenDetail;
  /** Safe human-facing provider display label (never credentials or endpoints). */
  providerLabel: string;
  /** Ordered IDs of the eligible Replies covered by this AI summary. */
  eligibleReplyIds: readonly string[];
  /** Ordered IDs of older local-only Replies in this mixed group, rendered separately in the outline. */
  localOnlyReplyIds: readonly string[];
  /** Validated verbatim selections in strict source order. */
  selections: readonly InboxSummarySelectionItem[];
  /** Epoch ms when the daemon accepted this validated summary. */
  createdAt: number;
}

/** Bounded snapshot payload carried in `ServerEvent["snapshot"]`. */
export interface InboxReplySummarySnapshot {
  generation: number;
  summaries: InboxReplyGroupSummary[];
  /** Safe content-free fallback reason codes for active local groups (at most 100 entries). */
  reasons: Record<string, InboxSummaryFallbackReason>;
}
