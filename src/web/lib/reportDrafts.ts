import { useCallback, useSyncExternalStore } from "react";
import type { ReplyRemovalReason } from "@shared/voice-replies.ts";

/**
 * What the operator is typing on each report card, by report chain (`rootId`).
 *
 * Kept by chain so an agent replacing its report (a new id with the same `rootId`) leaves the
 * words in the new card's box. Kept outside React state on purpose: a keystroke notifies only
 * the card that reads that chain, rather than re-rendering App and, with it, every open
 * conversation (whose transcript merge is the expensive part). One store per window.
 */
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

export interface ReplyDraftSource {
  replyId: string;
  sessionId: string;
  authorName: string;
  title: string;
}

export interface PreservedReplyDraft extends ReplyDraftSource {
  text: string;
  reason: ReplyRemovalReason | null;
}

const replySources = new Map<string, ReplyDraftSource>();
const preservedDrafts = new Map<string, PreservedReplyDraft>();
let preservedSnapshot: readonly PreservedReplyDraft[] = [];

function notify(): void {
  for (const listener of listeners) listener();
}

function refreshPreservedSnapshot(): void {
  preservedSnapshot = [...preservedDrafts.values()];
}

/** Listen for any draft changing. Exported for the hook and its test. */
export function subscribeReportDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The draft for a chain, or "" when there is none. */
export function reportDraft(rootId: string): string {
  return drafts.get(rootId) ?? "";
}

/** Set a chain's draft. An empty one is removed. */
export function setReportDraft(rootId: string, text: string): void {
  if (reportDraft(rootId) === text) return;
  if (text) drafts.set(rootId, text);
  else drafts.delete(rootId);
  notify();
}

/** An accepted send clears its own words (including a draft preserved by a racing SSE removal). */
export function clearReportDraft(rootId: string, sentText?: string): void {
  if (sentText === undefined || reportDraft(rootId) === sentText) {
    setReportDraft(rootId, "");
    if (rootId.startsWith("reply:")) replySources.delete(rootId.slice("reply:".length));
  }
  if (rootId.startsWith("reply:")) {
    const replyId = rootId.slice("reply:".length);
    const preserved = preservedDrafts.get(replyId);
    if (preserved && (sentText === undefined || preserved.text === sentText)) {
      preservedDrafts.delete(replyId);
      refreshPreservedSnapshot();
      notify();
    }
  }
}

/** A card's draft and its setter, re-rendering only that card when it changes. */
export function useReportDraft(rootId: string): [string, (text: string) => void] {
  const draft = useSyncExternalStore(subscribeReportDrafts, () => reportDraft(rootId), () => reportDraft(rootId));
  const set = useCallback((text: string) => setReportDraft(rootId, text), [rootId]);
  return [draft, set];
}

/** Record lightweight display metadata for a Reply so a vanished source can preserve an active draft. */
export function rememberReplyDraftSource(source: ReplyDraftSource): void {
  replySources.set(source.replyId, source);
}

/**
 * Preserve a non-empty draft when its Reply vanishes from the inbox (for example after held
 * playback finished, expiry, or another window marking it read) without silently moving the words
 * into another Reply's composer.
 */
export function preserveReplyDraftIfActive(replyId: string, reason: ReplyRemovalReason | null): boolean {
  const key = "reply:" + replyId;
  const text = drafts.get(key);
  if (!text || !text.trim()) {
    replySources.delete(replyId);
    return false;
  }
  const source = replySources.get(replyId) ?? {
    replyId,
    sessionId: "",
    authorName: "Agent",
    title: "Reply",
  };
  drafts.delete(key);
  replySources.delete(replyId);
  preservedDrafts.set(replyId, { ...source, text, reason });
  refreshPreservedSnapshot();
  notify();
  return true;
}

/**
 * Reattach a preserved draft back to its exact Reply composer when that Reply returns to the live
 * inbox (for example after toggling `voice-inbox-replies` off and back on, reconnecting, or
 * reopening a Reply whose follow-up task was cancelled), without overwriting newer words.
 */
export function restorePreservedReplyDraftIfReturned(replyId: string): boolean {
  const preserved = preservedDrafts.get(replyId);
  if (!preserved) return false;
  const key = "reply:" + replyId;
  const current = drafts.get(key);
  if (current && current.trim()) {
    if (current === preserved.text) {
      preservedDrafts.delete(replyId);
      refreshPreservedSnapshot();
      notify();
      return true;
    }
    return false;
  }
  drafts.set(key, preserved.text);
  replySources.set(replyId, {
    replyId: preserved.replyId,
    sessionId: preserved.sessionId,
    authorName: preserved.authorName,
    title: preserved.title,
  });
  preservedDrafts.delete(replyId);
  refreshPreservedSnapshot();
  notify();
  return true;
}

/** Reconcile active and preserved reply drafts against a fresh snapshot after reconnect. */
export function reconcilePreservedReplyDrafts(liveReplyIds: ReadonlySet<string>): void {
  let changed = false;
  for (const [replyId, preserved] of preservedDrafts.entries()) {
    if (!liveReplyIds.has(replyId)) continue;
    const key = "reply:" + replyId;
    const current = drafts.get(key);
    if (!current || !current.trim()) {
      drafts.set(key, preserved.text);
      replySources.set(replyId, {
        replyId: preserved.replyId,
        sessionId: preserved.sessionId,
        authorName: preserved.authorName,
        title: preserved.title,
      });
      preservedDrafts.delete(replyId);
      changed = true;
    } else if (current === preserved.text) {
      preservedDrafts.delete(replyId);
      changed = true;
    }
  }
  for (const [key, text] of drafts.entries()) {
    if (!key.startsWith("reply:")) continue;
    const replyId = key.slice("reply:".length);
    if (liveReplyIds.has(replyId)) continue;
    if (!text.trim()) {
      drafts.delete(key);
      replySources.delete(replyId);
      continue;
    }
    const source = replySources.get(replyId) ?? {
      replyId,
      sessionId: "",
      authorName: "Agent",
      title: "Reply",
    };
    drafts.delete(key);
    replySources.delete(replyId);
    preservedDrafts.set(replyId, { ...source, text, reason: null });
    changed = true;
  }
  if (changed) {
    refreshPreservedSnapshot();
    notify();
  }
}

export function hasPreservedReplyDraft(replyId: string): boolean {
  return preservedDrafts.has(replyId);
}

export function dismissPreservedReplyDraft(replyId: string): void {
  if (!preservedDrafts.delete(replyId)) return;
  refreshPreservedSnapshot();
  notify();
}

export function clearAllPreservedReplyDrafts(): void {
  if (!preservedDrafts.size && !replySources.size) return;
  preservedDrafts.clear();
  replySources.clear();
  refreshPreservedSnapshot();
  notify();
}

export function usePreservedReplyDrafts(): readonly PreservedReplyDraft[] {
  return useSyncExternalStore(subscribeReportDrafts, () => preservedSnapshot, () => preservedSnapshot);
}
