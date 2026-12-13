import { existsSync, readFileSync } from "node:fs";
import {
  COPILOT_BYTES_PER_TOKEN,
  COPILOT_DOC_PAGE_TOKENS,
  COPILOT_EXCERPT_CHARS,
  COPILOT_SEARCH_LIMIT,
  CopilotDocsIndexSchema,
  type CopilotDocMatch,
  type CopilotDocPage,
  type CopilotDocSection,
} from "@shared/copilot.ts";
import { copilotDocsIndexPath } from "../config.ts";

// Copilot's docs lookup (C7): `copilot_search_docs` and `copilot_read_doc` answer from
// `dist/copilot/docs-index.json`, the docs of the build the daemon is running. Read-only, local and
// lexical: no embeddings, no network. The file is loaded on first use, never at daemon start,
// because it is about 3.5 MB and most daemons never open it.

/** The index file is missing or unreadable: the build that wrote it did not run. */
export class CopilotDocsIndexUnavailable extends Error {
  constructor(readonly path: string, reason: string) {
    super(`The Copilot docs index is unavailable (${reason}). Run \`npm run copilot-knowledge\` or \`npm run build\`.`);
    this.name = "CopilotDocsIndexUnavailable";
  }
}

interface IndexedSection extends CopilotDocSection {
  terms: Map<string, number>;
  length: number;
}

export interface LoadedDocsIndex {
  sections: readonly IndexedSection[];
  byKey: ReadonlyMap<string, number>;
  documentFrequency: ReadonlyMap<string, number>;
  averageLength: number;
}

const loaded = new Map<string, LoadedDocsIndex>();

/** The index at `path`, parsed and term-counted once per path. Throws `CopilotDocsIndexUnavailable`. */
export function loadCopilotDocsIndex(path = copilotDocsIndexPath()): LoadedDocsIndex {
  const cached = loaded.get(path);
  if (cached) return cached;
  if (!existsSync(path)) throw new CopilotDocsIndexUnavailable(path, "the file does not exist");
  let parsed;
  try {
    parsed = CopilotDocsIndexSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new CopilotDocsIndexUnavailable(path, "the file is not JSON");
  }
  if (!parsed.success) throw new CopilotDocsIndexUnavailable(path, "the file is not a docs index this build reads");
  const index = buildIndex(parsed.data.sections);
  loaded.set(path, index);
  return index;
}

/** Forget every loaded index, so a test can point the daemon at a new file. */
export function resetCopilotDocsIndexForTests(): void {
  loaded.clear();
}

/** A title term counts this many times a text term, so a heading match outranks a passing mention. */
const TITLE_WEIGHT = 4;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** Words that carry no topic in a "how do I" question. */
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "get", "how", "i",
  "if", "in", "into", "is", "it", "its", "me", "my", "of", "on", "or", "so", "that", "the", "this", "to",
  "what", "when", "where", "which", "who", "why", "will", "with", "you", "your",
]);

/** Lowercase words, folded by `fold`, stop words dropped. Shared by the index and the query. */
export function copilotSearchTerms(text: string): string[] {
  const terms: string[] = [];
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (STOP_WORDS.has(word)) continue;
    terms.push(fold(word));
  }
  return terms;
}

/** A crude stemmer: enough that "turning on" finds "Turning voice on" and "residents" finds "resident". */
function fold(word: string): string {
  let stem = word;
  if (stem.length > 4 && stem.endsWith("ies")) stem = `${stem.slice(0, -3)}y`;
  else if (stem.length > 3 && stem.endsWith("s") && !stem.endsWith("ss") && !stem.endsWith("us")) stem = stem.slice(0, -1);
  if (stem.length > 5 && stem.endsWith("ing")) stem = stem.slice(0, -3);
  else if (stem.length > 5 && stem.endsWith("ed")) stem = stem.slice(0, -2);
  return stem;
}

function buildIndex(sections: readonly CopilotDocSection[]): LoadedDocsIndex {
  const documentFrequency = new Map<string, number>();
  const byKey = new Map<string, number>();
  let total = 0;
  const indexed = sections.map((section, position) => {
    byKey.set(section.key, position);
    const terms = new Map<string, number>();
    const title = copilotSearchTerms(`${section.title} ${section.path.replace(/^docs\/|\.md$/g, "")}`);
    const text = copilotSearchTerms(section.text);
    for (const term of title) terms.set(term, (terms.get(term) ?? 0) + TITLE_WEIGHT);
    for (const term of text) terms.set(term, (terms.get(term) ?? 0) + 1);
    for (const term of terms.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    const length = title.length * TITLE_WEIGHT + text.length;
    total += length;
    return { ...section, terms, length };
  });
  return { sections: indexed, byKey, documentFrequency, averageLength: sections.length ? total / sections.length : 0 };
}

/**
 * The sections that best answer `query`, best first: BM25 over each heading's own text, with its
 * title and file name weighted above the body. At most `limit`, capped at eight.
 */
export function searchDocs(query: string, limit = COPILOT_SEARCH_LIMIT, index = loadCopilotDocsIndex()): CopilotDocMatch[] {
  const terms = [...new Set(copilotSearchTerms(query))];
  if (terms.length === 0) return [];
  const count = index.sections.length;
  const scored: { section: IndexedSection; score: number }[] = [];
  for (const section of index.sections) {
    let score = 0;
    for (const term of terms) {
      const frequency = section.terms.get(term);
      if (!frequency) continue;
      const documents = index.documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (count - documents + 0.5) / (documents + 0.5));
      const norm = BM25_K1 * (1 - BM25_B + BM25_B * (section.length / (index.averageLength || 1)));
      score += idf * (frequency * (BM25_K1 + 1)) / (frequency + norm);
    }
    if (score > 0) scored.push({ section, score });
  }
  scored.sort((a, b) => b.score - a.score || a.section.key.localeCompare(b.section.key, "en-US"));
  const cap = Math.max(1, Math.min(Math.trunc(limit), COPILOT_SEARCH_LIMIT));
  return scored.slice(0, cap).map(({ section }) => ({
    key: section.key,
    title: section.title,
    excerpt: excerpt(section.text, terms),
  }));
}

/** About 300 characters of the section's body, starting near the first query term it contains. */
function excerpt(text: string, terms: readonly string[]): string {
  const body = text.replace(/^#{1,6}\s+.*\n?/, "").replace(/\s+/g, " ").trim();
  const lower = body.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const start = at < 0 ? 0 : Math.max(0, body.lastIndexOf(" ", Math.max(0, at - 60)) + 1);
  const slice = body.slice(start, start + COPILOT_EXCERPT_CHARS);
  return `${start > 0 ? "…" : ""}${slice}${start + COPILOT_EXCERPT_CHARS < body.length ? "…" : ""}`;
}

export type CopilotReadResult =
  | { ok: true; page: CopilotDocPage }
  | { ok: false; error: "unknown_section" | "no_such_page"; message: string };

/**
 * One page of the section `path#anchor`, subsections included, at most six thousand estimated
 * tokens a page. Only a key the index holds is read, so a path that is not a doc in this build -
 * `../` included - is refused rather than resolved.
 */
export function readDocSection(path: string, anchor: string, page = 1, index = loadCopilotDocsIndex()): CopilotReadResult {
  const key = `${path}#${anchor}`;
  const position = index.byKey.get(key);
  const head = position === undefined ? undefined : index.sections[position];
  if (position === undefined || !head) {
    return { ok: false, error: "unknown_section", message: `${key} is not a section of the docs. Find one with copilot_search_docs.` };
  }
  const parts = [head.text];
  for (const next of index.sections.slice(position + 1)) {
    if (next.path !== head.path || next.level <= head.level) break;
    parts.push(next.text);
  }
  const pages = paginate(parts.join("\n\n"));
  const text = pages[page - 1];
  if (text === undefined) {
    return { ok: false, error: "no_such_page", message: `${key} has ${pages.length} page${pages.length === 1 ? "" : "s"}.` };
  }
  return { ok: true, page: { key, title: head.title, page, pages: pages.length, text } };
}

const PAGE_BYTES = Math.floor(COPILOT_DOC_PAGE_TOKENS * COPILOT_BYTES_PER_TOKEN);
const utf8 = new TextEncoder();

/**
 * Pages of at most `PAGE_BYTES` UTF-8 bytes, which is six thousand estimated tokens. Split at line
 * ends where possible; a single line longer than a page is cut between characters.
 */
function paginate(text: string): string[] {
  const pages: string[] = [];
  let current: string[] = [];
  let bytes = 0;
  const push = () => {
    if (current.length) pages.push(current.join("\n"));
    current = [];
    bytes = 0;
  };
  for (const line of text.split("\n")) {
    const size = utf8.encode(line).length;
    if (current.length && bytes + 1 + size > PAGE_BYTES) push();
    if (size <= PAGE_BYTES) {
      bytes += (current.length ? 1 : 0) + size;
      current.push(line);
      continue;
    }
    let piece = "";
    let pieceBytes = 0;
    for (const character of line) {
      const width = utf8.encode(character).length;
      if (pieceBytes + width > PAGE_BYTES) {
        pages.push(piece);
        piece = "";
        pieceBytes = 0;
      }
      piece += character;
      pieceBytes += width;
    }
    current = [piece];
    bytes = pieceBytes;
  }
  push();
  return pages.length ? pages : [""];
}
