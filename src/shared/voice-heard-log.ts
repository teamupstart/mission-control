import { z } from "zod";
import { exactHeardLength, HEARD_NAME_WORDS } from "./voice-heard-words.ts";
import { keysSoundAlike, normalizeSpokenName, phoneticKey, type SpokenNameIdentity } from "./voice-names.ts";
import type { HeardEntry } from "./voice-routing.ts";

// The heard log: a local, text-only record of every Recently heard entry, kept on this Mac so
// routing can be improved from what voice actually heard. Never audio. See docs/voice.md.

/** How long an entry is kept, from when it was heard. */
export const HEARD_LOG_RETENTION_DAYS = 7;
export const HEARD_LOG_RETENTION_MS = HEARD_LOG_RETENTION_DAYS * 24 * 60 * 60_000;
/** The most entries kept. The oldest are deleted first. */
export const HEARD_LOG_MAX_ENTRIES = 5000;
/** How far into an utterance a roster name is looked for: its first five words. */
export const HEARD_LOG_NAME_WORDS = 5;
/** The most log entries one read returns. */
export const HEARD_LOG_PAGE_MAX = 500;
/** The most entries one read can name by ID. */
export const HEARD_LOG_IDS_MAX = 100;
export const HEARD_LOG_PAGE_DEFAULT = 100;

/** How a capture was opened: a held key, or Always-on listening. */
export const HEARD_CAPTURE_MODES = ["push-to-talk", "always-on"] as const;
export type HeardCaptureMode = (typeof HEARD_CAPTURE_MODES)[number];

/** A roster name found among the first five words: which, where (1 is the first word), and how. */
export interface HeardNameMatch {
  name: string;
  position: number;
  match: "exact" | "sound-alike";
  referenceName?: true;
}

/** One stored entry: the Recently heard row as it last read, its capture mode and nearest name. */
export interface HeardLogEntry extends HeardEntry {
  mode: HeardCaptureMode | null;
  closest: HeardNameMatch | null;
}

/** What `GET /api/voice/heard` says about the log on every read. */
export interface HeardLogStatus {
  enabled: boolean;
  retentionDays: number;
  maxEntries: number;
  /** Entries kept now and younger than the retention, whether or not the log is still recording. */
  stored: number;
  /**
   * Changes whenever rows read earlier may be gone or have a row saved among them: when the daemon
   * starts, on Clear, and when a capture is saved below the newest row. Rows read under another
   * epoch are read again from the newest.
   */
  epoch: string;
}

/**
 * A page of the log, newest first by `(time, id)`. `more` is true when older entries remain past
 * this page; the next page starts strictly below the last entry's `(time, id)`.
 */
export interface HeardLogPage extends HeardLogStatus {
  entries: HeardLogEntry[];
  more: boolean;
}

const MS = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * The query that asks `GET /api/voice/heard` for a page of the log: entries heard at or after
 * `since`, strictly below the `before`/`beforeId` cursor in `(time, id)` order (`before` alone:
 * heard before it), only those named in `ids` (comma-separated), at most `limit` of them, newest
 * first. The log alone is paged: the in-memory list never shifts a page. Without any of these the
 * route answers with the in-memory list and the log's status only.
 */
export const HeardLogQuerySchema = z.object({
  since: MS.optional(),
  before: MS.optional(),
  beforeId: z.string().min(1).max(256).optional(),
  ids: z.string().max(HEARD_LOG_IDS_MAX * 257).transform((list) => list.split(","))
    .pipe(z.array(z.string().min(1).max(256)).min(1).max(HEARD_LOG_IDS_MAX)).optional(),
  limit: z.coerce.number().int().min(1).max(HEARD_LOG_PAGE_MAX).optional(),
}).refine((query) => query.beforeId === undefined || query.before !== undefined,
  { message: "beforeId needs before." });
export type HeardLogQuery = z.infer<typeof HeardLogQuerySchema>;

export function heardLogQueryRequested(query: Record<string, string | undefined>): boolean {
  return ["since", "before", "beforeId", "ids", "limit"].some((key) => query[key] !== undefined);
}

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;

function heardWords(text: string): string[] {
  return Array.from(text.matchAll(WORD), (match) => normalizeSpokenName(match[0]));
}

/** The words before a name at `position`, as heard, for a prefix table. Empty at position 1. */
export function heardPrefixWords(text: string, position: number): string[] {
  return heardWords(text).slice(0, Math.max(0, position - 1)).map((word) => word.replace(/[’']s$/u, ""));
}

/**
 * Whether heard words are a roster name, by the same rules the router applies to an opening
 * name: identical (a possessive counts), or sounding alike by key with a partial name refused,
 * so "Will" never counts as Willow.
 */
function nameMatch(heard: string, name: string): HeardNameMatch["match"] | null {
  const possessive = heard.replace(/[’']s$/u, "");
  if (heard === name || possessive === name) return "exact";
  const heardKey = phoneticKey(heard);
  const nameKey = phoneticKey(name);
  if (name.startsWith(possessive) || (heardKey === nameKey && possessive.startsWith(name))) return null;
  return keysSoundAlike(heardKey, nameKey) ? "sound-alike" : null;
}

/** How one roster name matches the heard words from `start`, and how many of them it takes. */
function nameAt(words: readonly string[], start: number, nameWords: readonly string[]): { match: HeardNameMatch["match"]; span: number } | null {
  const name = nameWords.join(" ");
  const span = (length: number) => start + length <= words.length ? words.slice(start, start + length).join(" ") : undefined;
  // Exactly as the router reads a name ("Bug fix" is Bugfix): up to `HEARD_NAME_WORDS` words, or the name's own count.
  // A possessive counts here, as it does in `nameMatch`: "Bug fix's build broke" is about Bugfix.
  const spans = Array.from({ length: Math.max(HEARD_NAME_WORDS, nameWords.length) }, (_, i) => span(i + 1)?.replace(/[’']s$/u, ""));
  const exact = exactHeardLength(spans, name);
  if (exact !== null) return { match: "exact", span: exact };
  const own = span(nameWords.length);
  const match = own === undefined ? null : nameMatch(own, name);
  return match ? { match, span: nameWords.length } : null;
}

/**
 * The roster name that starts earliest within the first `window` words of `text`, or null. At
 * one position an exact match beats a sound-alike. As in the router, the exact match over the
 * fewest words wins, and among sound-alikes the longest name.
 */
export function closestRosterName(text: string, roster: readonly SpokenNameIdentity[],
  window = HEARD_LOG_NAME_WORDS): HeardNameMatch | null {
  const words = heardWords(text);
  const names = roster.map((entry) => ({ entry, words: heardWords(entry.name) })).filter((name) => name.words.length > 0);
  for (let start = 0; start < Math.min(window, words.length); start++) {
    let best: { found: HeardNameMatch; span: number } | null = null;
    for (const { entry, words: nameWords } of names) {
      const at = nameAt(words, start, nameWords);
      if (!at) continue;
      const { match, span } = at;
      const better = !best || (match === "exact" && best.found.match !== "exact")
        || (match === best.found.match && (match === "exact" ? span < best.span : span > best.span));
      if (better) {
        best = { span, found: { name: entry.name, position: start + 1, match,
          ...(entry.isReferenceName && { referenceName: true as const }) } };
      }
    }
    if (best) return best.found;
  }
  return null;
}
