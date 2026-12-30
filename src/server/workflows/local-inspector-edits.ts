import { isUtf8 } from "node:buffer";
import { setImmediate } from "node:timers/promises";
import { INSPECTOR_UNIT_SATURATION } from "@shared/inspector-review.ts";
import { REPOSITORY_DEFAULT_BUDGETS, type RepositoryViewDescriptor } from "@shared/repository-access.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { holdsSecretShape, PRIVATE_KEY_HEADER } from "@shared/secret-shapes.ts";
import { guidanceReadsForPaths } from "../inspector/brief.ts";
import { REVIEW_PROMPT_CAPS } from "../inspector/prompt.ts";
import { scrubCodeSecrets } from "../util/scrub-secrets.ts";
import { sha256 } from "./repository-artifact/format.ts";
import { RepositoryGitOutputLimit } from "./persona-workload/git.ts";
import { InventoryGap, type Inventory, type Pair, type Core, type Entry, type enumerate } from "./local-inspector-inventory.ts";

const rangeLimit = 4096;
const declarationLimit = 32;
const overflowDeclarationLimit = 128;
// One small byte read per declaration leaves room for the anchor, searches
// and other declarations in the same journal, including base64 framing.
const declarationWindowBytes = 512;
const NON_CODE_DECLARATION_EXTENSIONS = new Set([
  ".md", ".mdx", ".markdown", ".json", ".jsonc", ".yaml", ".yml", ".toml",
  ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".csv", ".lock", ".snap",
]);

function supportsCodeDeclarations(path: string | null) {
  if (!path) return false;
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/")) return true;
  return !NON_CODE_DECLARATION_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "case", "throw", "in", "typeof", "void", "delete",
  "new", "yield", "await", "else", "do", "export", "default", "extends",
]);

const CONTROL_HEADER_KEYWORDS = new Set(["if", "while", "with"]);

function isIdentStart(byte: number) {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || byte === 95 || byte === 36;
}

function isIdentPart(byte: number) {
  return isIdentStart(byte) || (byte >= 48 && byte <= 57);
}

/**
 * Replace comments, string/template literals, and regex literals with spaces of identical
 * byte length so lexical declaration extraction preserves exact byte offsets while ignoring
 * prose inside strings, templates, regexes, and comments.
 */
export function maskStringsAndComments(data: Buffer): string {
  const out = Buffer.from(data);
  const n = out.length;
  const templateBraces: number[] = [];
  const parenStack: ("for" | "control" | "other")[] = [];
  let lastKeyword: string | null = null;
  let afterDot = false;
  let regexAllowed = true;
  let i = 0;

  const scanTemplate = () => {
    while (i < n) {
      const c = out[i]!;
      if (c === 92 && i + 1 < n) {
        out[i++] = 32;
        if (out[i] !== 10) out[i] = 32;
        i++;
        continue;
      }
      if (c === 96) {
        out[i++] = 32;
        regexAllowed = false;
        lastKeyword = null;
        afterDot = false;
        return;
      }
      if (c === 36 && out[i + 1] === 123) {
        out[i++] = 32;
        out[i++] = 32;
        templateBraces.push(0);
        regexAllowed = true;
        lastKeyword = null;
        afterDot = false;
        return;
      }
      if (c !== 10) out[i] = 32;
      i++;
    }
  };

  while (i < n) {
    const c = out[i]!;
    const next = out[i + 1];
    // Whitespace preserves regexAllowed and lastKeyword state.
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
      continue;
    }
    // Line comment: // ... \n
    if (c === 47 && next === 47) {
      while (i < n && out[i] !== 10) out[i++] = 32;
      continue;
    }
    // Block comment: /* ... */
    if (c === 47 && next === 42) {
      out[i++] = 32;
      out[i++] = 32;
      while (i < n && !(out[i] === 42 && out[i + 1] === 47)) {
        if (out[i] !== 10) out[i] = 32;
        i++;
      }
      if (i < n) {
        out[i++] = 32;
        if (i < n) out[i++] = 32;
      }
      continue;
    }
    // Regex literal: /pattern/flags (cannot span an unescaped newline).
    if (c === 47 && regexAllowed) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const ch = out[j]!;
        if (ch === 10 || ch === 13) break;
        if (ch === 92 && j + 1 < n && out[j + 1] !== 10 && out[j + 1] !== 13) {
          j += 2;
          continue;
        }
        if (ch === 91) inClass = true;
        else if (ch === 93) inClass = false;
        else if (ch === 47 && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        for (let k = i; k <= j; k++) out[k] = 32;
        i = j + 1;
        while (i < n && ((out[i]! >= 65 && out[i]! <= 90) || (out[i]! >= 97 && out[i]! <= 122))) out[i++] = 32;
        regexAllowed = false;
        lastKeyword = null;
        afterDot = false;
        continue;
      }
      i++;
      regexAllowed = true;
      lastKeyword = null;
      afterDot = false;
      continue;
    }
    // Single-quoted or double-quoted string (terminates on unescaped LF to avoid desync).
    if (c === 34 || c === 39) {
      const quote = c;
      out[i++] = 32;
      while (i < n && out[i] !== quote && out[i] !== 10) {
        if (out[i] === 92 && i + 1 < n) {
          out[i++] = 32;
          if (out[i] !== 10) out[i++] = 32;
          continue;
        }
        out[i++] = 32;
      }
      if (i < n && out[i] === quote) out[i++] = 32;
      regexAllowed = false;
      lastKeyword = null;
      afterDot = false;
      continue;
    }
    // Backtick template literal with nested ${...} support.
    if (c === 96) {
      out[i++] = 32;
      lastKeyword = null;
      afterDot = false;
      scanTemplate();
      continue;
    }
    // Track brace nesting inside template interpolations.
    if (templateBraces.length) {
      if (c === 123) {
        templateBraces[templateBraces.length - 1]!++;
        regexAllowed = true;
        lastKeyword = null;
        afterDot = false;
        i++;
        continue;
      }
      if (c === 125) {
        const depth = templateBraces[templateBraces.length - 1]!;
        if (depth === 0) {
          templateBraces.pop();
          out[i++] = 32;
          lastKeyword = null;
          afterDot = false;
          scanTemplate();
          continue;
        }
        templateBraces[templateBraces.length - 1] = depth - 1;
        regexAllowed = false;
        lastKeyword = null;
        afterDot = false;
        i++;
        continue;
      }
    }
    if (isIdentStart(c)) {
      const start = i++;
      while (i < n && isIdentPart(out[i]!)) i++;
      const word = out.toString("latin1", start, i);
      if (afterDot) {
        regexAllowed = false;
        lastKeyword = null;
        afterDot = false;
      } else {
        regexAllowed = REGEX_PRECEDING_KEYWORDS.has(word) || (word === "of" && parenStack.at(-1) === "for");
        lastKeyword = word;
      }
      continue;
    }
    if (c >= 48 && c <= 57) {
      i++;
      while (i < n && (isIdentPart(out[i]!) || out[i] === 46)) i++;
      regexAllowed = false;
      lastKeyword = null;
      afterDot = false;
      continue;
    }
    if (c === 40) {
      parenStack.push(lastKeyword === "for" ? "for" : lastKeyword && CONTROL_HEADER_KEYWORDS.has(lastKeyword) ? "control" : "other");
      regexAllowed = true;
      lastKeyword = null;
      afterDot = false;
      i++;
      continue;
    }
    if (c === 41) {
      const kind = parenStack.pop();
      regexAllowed = kind === "control" || kind === "for";
      lastKeyword = null;
      afterDot = false;
      i++;
      continue;
    }
    // Punctuation: closing brackets disallow regex; operators/delimiters allow it.
    regexAllowed = c !== 93;
    lastKeyword = null;
    afterDot = c === 46;
    i++;
  }
  return out.toString("latin1");
}

type Bodies = Record<Core["side"], Buffer>;
type Source = Awaited<ReturnType<typeof enumerate>>;

export async function bodies(store: Inventory, pair: Pair, signal: AbortSignal) {
  const read = async (mode: string, id: string) => {
    if (mode === "000000" || mode === "160000") return Buffer.alloc(0);
    try { return await store.read("blob", id, signal); }
    catch { throw new InventoryGap("object", pair.id); }
  };
  return { old: await read(pair.oldMode, pair.oldId), new: await read(pair.newMode, pair.newId) };
}

function classify(data: Buffer) {
  if (data.includes(0) || !isUtf8(data)) return "binary";
  const text = data.toString();
  if (/^version https?:\/\/(git-lfs\.github\.com|hawser\.github\.com)\/spec\//m.test(text)) return "lfs";
  // Check the complete source before any edit, line or byte boundary can divide a secret.
  if (holdsSecretShape(text) || scrubCodeSecrets(text) !== text) return "redaction";
  return null;
}

export function core(entryId: string, side: Core["side"], data: Buffer, start: number, end: number, line: number): Core {
  const bytes = data.subarray(start, end);
  let lines = 0;
  for (let pos = bytes.indexOf(10); pos >= 0; pos = bytes.indexOf(10, pos + 1)) lines++;
  // A split line counts exactly once, in the piece which ends it.
  if (end === data.length && bytes.length && bytes.at(-1) !== 10) lines++;
  return { entryId, side, start, end, line, lines, digest: sha256(bytes) };
}

function replacement(entry: Entry, data: Bodies) {
  entry.ranges = [];
  entry.replacement = entry.status === "M";
  for (const side of ["old", "new"] as const) {
    if (data[side].length) entry.ranges.push(core(entry.id, side, data[side], 0, data[side].length, 1));
  }
}

// Include terminators in the keys so a final-newline change remains a real edit.
// Latin-1 gives a one-to-one mapping of the sealed bytes to string keys.
function* lineKeys(bytes: Buffer) {
  for (let start = 0; start < bytes.length;) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf + 1;
    yield bytes.toString("latin1", start, end);
    start = end;
  }
}

function sharesLine(old: Buffer, next: Buffer) {
  if (!old.length || !next.length) return false;
  // Index only the smaller side of this block, bounded by the paired source cap.
  const indexOld = old.length <= next.length;
  const lines = new Set(lineKeys(indexOld ? old : next));
  for (const key of lineKeys(indexOld ? next : old)) if (lines.has(key)) return true;
  return false;
}

// Keep the renderer and the independent count check on the same alignment policy.
function editDiff(source: Source) {
  return ["diff", "--minimal", "--text", ...source.diffFlags];
}

// Duplicate lines can shift a matching context row and hide a redundant removal
// and addition across blocks. Verify the edit distance independently of the patch.
// The NUL-delimited blob comparison names both full IDs, with no checkout paths.
async function verifyAlignment(source: Source, entry: Entry, removed: number, added: number) {
  const { oldId, newId } = entry;
  const expected = Buffer.from(added + "\t" + removed + "\t\0" + oldId + "\0" + newId + "\0");
  const parts: Buffer[] = [];
  await source.run([...editDiff(source), "--numstat", "-z",
    oldId, newId, "--"], 256, chunk => parts.push(chunk));
  if (!Buffer.concat(parts).equals(expected)) throw new InventoryGap("patch", entry.id);
}

// Compare both streams, including every unchanged span between hunks. Headers in the
// body carry a prefix and can never reset coordinates. Never use a patch as blob storage.
async function replay(source: Source, entry: Entry, data: Bodies, patch: string) {
  const fail = (): never => { throw new InventoryGap("patch", entry.id); };
  const cursor = { old: 0, new: 0 }, line = { old: 1, new: 1 };
  const left = { old: 0, new: 0 };
  let hunk: typeof cursor | undefined;
  let marker = false;
  function next(side: Core["side"]) {
    const start = cursor[side];
    if (start >= data[side].length) return fail();
    const end = data[side].indexOf(10, start);
    cursor[side] = end < 0 ? data[side].length : end + 1;
    line[side]++;
    return data[side].subarray(start, cursor[side]);
  }
  // Stage at most 4096 ranges until the complete alignment has been verified.
  // Keep counting and checking edits even when full replacement is required.
  let blocks = 0, removed = 0, added = 0;
  let pending: Core[] | null = [];
  let block: { start: typeof cursor; first: typeof line } | undefined;
  const finishBlock = () => {
    if (!block) return;
    const { start, first } = block;
    block = undefined;
    // A shared line can be aligned as context. Reject both wholly redundant blocks
    // and padded replacements before counting either side toward the range limit.
    if (sharesLine(data.old.subarray(start.old, cursor.old), data.new.subarray(start.new, cursor.new))) fail();
    blocks++;
    removed += line.old - first.old;
    added += line.new - first.new;
    if (!pending) return;
    for (const side of ["old", "new"] as const) {
      if (start[side] === cursor[side]) continue;
      if (pending.length >= rangeLimit) {
        pending = null;
        return;
      }
      pending.push(core(entry.id, side, data[side], start[side], cursor[side], first[side]));
    }
  };
  const finishHunk = (nextOldLine?: number) => {
    if (!hunk) return;
    if (left.old || left.new || marker) fail();
    if (data.old.subarray(hunk.old, cursor.old).equals(data.new.subarray(hunk.new, cursor.new))) fail();
    // A header alone cannot separate edits. Carry the block across a zero-line
    // gap until an explicit context row, a verified skipped span, or patch EOF.
    if (nextOldLine !== line.old) finishBlock();
  };
  for (let i = 0; i < patch.length;) {
    const end = patch.indexOf("\n", i);
    if (end < 0) return fail();
    const row = patch.slice(i, end);
    i = end + 1;
    if (marker) {
      if (row !== "\\ No newline at end of file") fail();
      marker = false;
      continue;
    }
    if (row.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(row) ?? fail();
      const oldCount = Number(m[2] ?? 1), newCount = Number(m[4] ?? 1);
      const a = Number(m[1]) + Number(!oldCount), b = Number(m[3]) + Number(!newCount);
      if (a < line.old || a - line.old !== b - line.new || !(oldCount || newCount)) fail();
      finishHunk(a);
      left.old = oldCount;
      left.new = newCount;
      while (line.old < a) if (!next("old").equals(next("new"))) fail();
      hunk = { ...cursor };
      continue;
    }
    if (!hunk) {
      if (!/^(diff --git |index |old mode |new mode |new file mode |deleted file mode |--- |\+\+\+ )/.test(row)) fail();
      continue;
    }
    const side = row[0] === "-" ? "old" : row[0] === "+" ? "new" : null;
    if (!side && row[0] !== " ") fail();
    if (!side) finishBlock();
    else {
      block ??= { start: { ...cursor }, first: { ...line } };
      // Git emits all removals before additions in a single edit block.
      if (side === "old" && cursor.new !== block.start.new) fail();
    }
    const consume = (s: Core["side"]) => {
      if (left[s]-- <= 0) fail();
      return next(s);
    };
    const value = consume(side ?? "old");
    if (!side && !value.equals(consume("new"))) fail();
    marker = value.at(-1) !== 10;
    if (value.toString("utf8", 0, value.length - Number(!marker)) !== row.slice(1)) fail();
  }
  finishHunk();
  if (!data.old.subarray(cursor.old).equals(data.new.subarray(cursor.new))) fail();
  if (blocks > 1 && removed && added) await verifyAlignment(source, entry, removed, added);
  if (pending) entry.ranges = pending;
  else replacement(entry, data);
}

const diffLimit = 4 << 20;
async function patchText(source: Source, ids: string[], context: 0 | 3) {
  const parts: Buffer[] = [];
  try {
    await source.run([...editDiff(source), "--patch", "--unified=" + context,
      "--inter-hunk-context=0", ...ids, "--"], 12 << 20, chunk => parts.push(chunk));
  } catch (error) {
    if (error instanceof RepositoryGitOutputLimit) return null;
    throw error;
  }
  const patch = Buffer.concat(parts);
  if (!isUtf8(patch)) throw new InventoryGap("patch");
  // Only coordinates are verified. Drop Git's optional function labels before
  // replay and prompt sizing. Body rows always have a prefix after the LF.
  return patch.toString().replace(/(\n@@ [^@\n]+ @@)[^\n]+/g, "$1");
}

// Match the entire preamble in Git order. Only the index abbreviations may vary in
// length. Mode-only changes and empty additions/deletions have no hunk to replay.
function verifiedHunks(entry: Entry, section: string, header: string) {
  const fail = (): never => { throw new InventoryGap("patch", entry.id); };
  let offset = header.length + 1;
  const expect = (line: string) => {
    if (!section.startsWith(line + "\n", offset)) fail();
    offset += line.length + 1;
  };
  const { oldMode, newMode, oldId, newId, status } = entry;
  if (status === "A") expect("new file mode " + newMode);
  else if (status === "D") expect("deleted file mode " + oldMode);
  else if (oldMode !== newMode) {
    expect("old mode " + oldMode);
    expect("new mode " + newMode);
  }
  if (oldId !== newId) {
    const index = /^index ([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})(?: ([0-7]{6}))?\n/.exec(section.slice(offset)) ?? fail();
    if (!oldId.startsWith(index[1]!) || !newId.startsWith(index[2]!) ||
        index[3] !== (oldMode === newMode ? oldMode : undefined)) fail();
    offset += index[0].length;
    if (entry.oldBytes || entry.newBytes) {
      // Git terminates an unquoted pathname containing spaces with a tab.
      const path = entry.path! + (entry.path!.includes(" ") ? "\t" : "");
      expect("--- " + (status === "A" ? "/dev/null" : "a/" + path));
      expect("+++ " + (status === "D" ? "/dev/null" : "b/" + path));
      if (!section.startsWith("@@ ", offset)) fail();
      return section.slice(offset);
    }
  }
  if (section.length !== offset) fail();
  return "";
}

// The legacy renderer uses a checkout, buffered names and a scrubbed string. Use the
// same Git format on sealed trees only when every section can be mapped losslessly.
async function singlePatch(source: Source, context: 0 | 3, entries: Iterable<Entry>) {
  const expected = new Map<string, Entry>();
  for (const entry of entries) expected.set("diff --git a/" + entry.path + " b/" + entry.path, entry);
  const text = await patchText(source, [source.oldTree, source.tree], context);
  if (text === null) return null;
  const sections = new Map<string, string>();
  for (const section of text.split(/(?<=\n)(?=diff --git )/)) {
    const key = section.slice(0, section.indexOf("\n"));
    const entry = expected.get(key);
    if (!entry) throw new InventoryGap("patch");
    expected.delete(key);
    sections.set(entry.id, verifiedHunks(entry, section, key));
  }
  if (expected.size) throw new InventoryGap("patch");
  return { text, sections };
}

// Matches never overlap. Seek by exclusive end so a split between the
// keyword and the end of the name requires the search in both children.
export function* declarationsInRange(seeds: Entry["removedDeclarations"], start: number, end: number) {
  let lo = 0, hi = seeds.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const seed = seeds[mid]!;
    if ((seed.nameEnd ?? seed.offset + 1) <= start) lo = mid + 1;
    else hi = mid;
  }
  for (; lo < seeds.length && seeds[lo]!.offset < end; lo++) yield seeds[lo]!;
}

function candidateSearches(path: string, entry: Entry, ranges: Core[]) {
  const file = path.split("/").at(-1)!;
  const terms = new Map<string, Set<number>>([[file.replace(/\.[^.]+$/, "") || file, new Set()]]);
  const mixed = ranges.some(range => range.edit !== ranges[0]!.edit);
  for (const side of ["old", "new"] as const) {
    const seeds = side === "old" ? entry.removedDeclarations : entry.addedDeclarations ?? [];
    for (const range of ranges) if (range.side === side)
      for (const { name } of declarationsInRange(seeds, range.start, range.end)) {
        const edits = terms.get(name) ?? new Set<number>();
        if (mixed && range.edit !== undefined) edits.add(range.edit);
        terms.set(name, edits);
      }
  }
  return { terms, mixed };
}

export function requiredSearches(path: string, entry: Entry, ranges: Core[]) {
  const { terms, mixed } = candidateSearches(path, entry, ranges);
  const overflowNames: string[] = [];
  if (entry.overflowDeclarations?.length) {
    const seenOverflow = new Set<string>();
    for (const side of ["old", "new"] as const) {
      const seeds = entry.overflowDeclarations.filter(d => d.side === side);
      if (!seeds.length) continue;
      for (const range of ranges) if (range.side === side)
        for (const { name } of declarationsInRange(seeds, range.start, range.end)) {
          if (!terms.has(name) && !seenOverflow.has(name)) {
            seenOverflow.add(name);
            overflowNames.push(name);
          }
        }
    }
  }
  if (!entry.searchHits) {
    // In a mixed assignment a declaration hit belongs to each declaring edit.
    // A module-only search leaves the choice of responsible edit to the reviewer.
    return {
      searches: [...terms.keys()],
      ...(mixed && { searchEdits: [...terms.values()].map(ids => [...ids]) }),
      ...(overflowNames.length && { advisorySearches: overflowNames }),
      ...(entry.omittedDeclarations && { omittedDeclarations: entry.omittedDeclarations }),
    };
  }
  const searches: string[] = [];
  const searchEdits: number[][] = [];
  const advisory: string[] = [];
  const maxSearches = Math.max(0, REPOSITORY_DEFAULT_BUDGETS.attemptCalls - 1 - guidanceReadsForPaths([path]));
  for (const [term, edits] of terms) {
    const hits = Object.hasOwn(entry.searchHits, term) ? entry.searchHits[term]! : 0;
    const editIds = [...edits];
    if (hits >= INSPECTOR_UNIT_SATURATION || searches.length >= maxSearches) {
      advisory.push(term);
      continue;
    }
    searches.push(term);
    if (mixed) searchEdits.push(editIds);
  }
  for (const name of overflowNames) {
    if (!advisory.includes(name)) advisory.push(name);
  }
  return {
    searches,
    ...(mixed && { searchEdits }),
    ...(advisory.length && { advisorySearches: advisory }),
    ...(entry.omittedDeclarations && { omittedDeclarations: entry.omittedDeclarations }),
  };
}

// Single-pass byte-level Aho-Corasick matcher so worktree hit counting stays O(blobBytes)
// regardless of how many distinct search terms are active. Counts at most one hit per line
// per term (matching reader.ts case-sensitive line search) and caps each term at saturation.
function buildMultiPatternMatcher(terms: readonly string[]) {
  const next: Map<number, number>[] = [new Map()];
  const fail: number[] = [0];
  const outputs: number[][] = [[]];
  for (let t = 0; t < terms.length; t++) {
    const bytes = Buffer.from(terms[t]!, "utf8");
    if (!bytes.length) continue;
    let state = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      let child = next[state]!.get(b);
      if (child === undefined) {
        child = next.length;
        next[state]!.set(b, child);
        next.push(new Map());
        fail.push(0);
        outputs.push([]);
      }
      state = child;
    }
    outputs[state]!.push(t);
  }
  const queue: number[] = [];
  for (const child of next[0]!.values()) queue.push(child);
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head]!;
    for (const [b, child] of next[state]!) {
      queue.push(child);
      let f = fail[state]!;
      while (f !== 0 && !next[f]!.has(b)) f = fail[f]!;
      fail[child] = next[f]!.get(b) ?? 0;
      const inherited = outputs[fail[child]!]!;
      if (inherited.length) outputs[child]!.push(...inherited);
    }
  }
  const lastLine = new Int32Array(terms.length);
  return {
    scan(data: Buffer, weight: number, counts: Int32Array, activeCount: { value: number }) {
      if (!activeCount.value || !data.length) return;
      lastLine.fill(-1);
      let state = 0;
      let line = 0;
      for (let i = 0; i < data.length; i++) {
        const b = data[i]!;
        if (b === 10) {
          state = 0;
          line++;
          continue;
        }
        while (state !== 0 && !next[state]!.has(b)) state = fail[state]!;
        state = next[state]!.get(b) ?? 0;
        const matched = outputs[state]!;
        if (matched.length) {
          for (let k = 0; k < matched.length; k++) {
            const t = matched[k]!;
            if (counts[t]! >= INSPECTOR_UNIT_SATURATION || lastLine[t] === line) continue;
            lastLine[t] = line;
            const updated = Math.min(INSPECTOR_UNIT_SATURATION, counts[t]! + weight);
            counts[t] = updated;
            if (updated >= INSPECTOR_UNIT_SATURATION) {
              activeCount.value--;
              if (!activeCount.value) return;
            }
          }
        }
      }
    },
  };
}

type WorktreeFile = Pick<RepositoryViewDescriptor["worktree"][number], "path" | "kind" | "binary" | "blob">;

// A declaration may be seeded after its callers in path order. Collect all terms
// first, then count against every verified new regular file in the sealed worktree
// (changed files first, then unchanged worktree blobs) in one pass per blob. Terms
// that reach saturation are recorded and demoted to advisory searches rather than
// refusing the review.
async function indexSearchHits(store: Inventory, signal: AbortSignal, worktree?: readonly WorktreeFile[]) {
  const termIndex = new Map<string, number>();
  const allTerms: string[] = [];
  const changedPaths = new Set<string>();
  const entryTerms = new Map<string, string[]>();
  for (const entry of store.entries()) {
    signal.throwIfAborted();
    if (!entry.path) throw new InventoryGap("policy", entry.id);
    changedPaths.add(entry.path);
    const terms = [...candidateSearches(entry.path, entry, entry.ranges).terms.keys()];
    entryTerms.set(entry.id, terms);
    for (const query of terms) {
      store.seedSearch(query);
      if (!termIndex.has(query)) {
        termIndex.set(query, allTerms.length);
        allTerms.push(query);
      }
    }
  }
  const counts = new Int32Array(allTerms.length);
  const activeCount = { value: allTerms.length };
  const matcher = allTerms.length ? buildMultiPatternMatcher(allTerms) : null;
  let scanned = 0;
  const applyBlob = async (data: Buffer, weight: number) => {
    if (!matcher || !activeCount.value) return;
    matcher.scan(data, weight, counts, activeCount);
    // Let the deadline interrupt scanning across many large files.
    scanned += data.length;
    if (scanned >= 64 * 1024 * 1024) {
      await setImmediate(undefined, { signal });
      scanned = 0;
    }
  };
  for (const entry of store.entries()) {
    signal.throwIfAborted();
    if (!activeCount.value) break;
    if (!entry.newMode.startsWith("100") || !entry.newBytes) continue;
    const data = await store.read("blob", entry.newId, signal);
    await applyBlob(data, 1);
  }
  if (worktree && activeCount.value) {
    // Scan remaining approved regular text files in the sealed worktree so symbols with
    // >= 50 callers across unchanged files are also detected before runtime search saturation.
    const unchangedByBlob = new Map<string, number>();
    for (const file of worktree) {
      if (changedPaths.has(file.path) || file.kind !== "file" || file.binary || !file.blob || !approvedPath(file.path)) continue;
      unchangedByBlob.set(file.blob, (unchangedByBlob.get(file.blob) ?? 0) + 1);
    }
    const blobs = [...unchangedByBlob.entries()];
    const batchSize = 16;
    for (let i = 0; i < blobs.length && activeCount.value; i += batchSize) {
      signal.throwIfAborted();
      const batch = blobs.slice(i, i + batchSize);
      const loaded = await Promise.all(batch.map(async ([blobId, weight]) => {
        try {
          const data = await store.read("blob", blobId, signal);
          if (data.includes(0) || !isUtf8(data)) return null;
          return { data, weight };
        } catch (error) {
          if (signal.aborted) throw error;
          return null;
        }
      }));
      for (const item of loaded) {
        if (!item || !activeCount.value) continue;
        await applyBlob(item.data, item.weight);
      }
    }
  }
  for (let t = 0; t < allTerms.length; t++) {
    const hits = counts[t]!;
    if (hits) store.addSearchHits(allTerms[t]!, hits);
  }
  for (const { entry, save } of store.rows()) {
    const terms = entryTerms.get(entry.id);
    if (!terms) continue;
    const hits: Record<string, number> = Object.create(null);
    for (const query of terms) hits[query] = counts[termIndex.get(query)!] ?? 0;
    entry.searchHits = hits;
    save();
  }
}

// Replay proves complete line coordinates. Only emit an edit if every line in
// it is byte-identical after whole-blob scrubbing, before any unit can split it.
// Ambiguous armour or a change to line coordinates leaves only metadata.
function editsClearRedaction(entry: Entry, data: Bodies) {
  if (entry.replacement) return false;
  let previous: string[] | undefined;
  for (const side of ["old", "new"] as const) {
    const text = data[side].toString();
    const clean = scrubCodeSecrets(text);
    if (PRIVATE_KEY_HEADER.test(text) || holdsSecretShape(clean)) return false;
    const lines = clean.split("\n");
    const originalLines = text.split("\n");
    if (lines.length !== originalLines.length) return false;
    const protectedLines = originalLines.filter((line, i) => line !== lines[i]);
    if (previous && (previous.length !== protectedLines.length || previous.some((line, i) => line !== protectedLines[i]))) return false;
    previous = protectedLines;
    for (const range of entry.ranges) {
      if (range.side !== side) continue;
      const original = data[side].toString("utf8", range.start, range.end);
      const rendered = lines.slice(range.line - 1, range.line - 1 + range.lines).join("\n");
      if (original !== rendered + (original.endsWith("\n") ? "\n" : "")) return false;
    }
  }
  return true;
}

function entryChecks(pair: Pair, reviewer: boolean, gap: Entry["gap"]) {
  const { oldMode, newMode } = pair;
  const checks = reviewer ? [] : ["group", "consumers", "registrations", "schema-readers-writers", "tests"];
  if (oldMode !== newMode) checks.push("metadata");
  if (oldMode === "120000" || newMode === "120000") checks.push("literal-link");
  if (gap) checks.push(gap);
  if (pair.status !== "A" && pair.oldId !== pair.newId) checks.push("removed-symbols", "surviving-callers");
  if (pair.status === "D") checks.push("absence");
  return checks;
}

// Before the shared redactor, short assignments in unchanged lines didn't
// add a context label. This is a candidate for matching old hashes only.
// Never use this historical pattern to decide which source bytes are safe.
const oldAssignment = /\b(password|passwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret)\b\s*[:=]\s*(["'][^"'\n]{8,}["']|[A-Za-z0-9+/=_-]{20,})/i;

export async function restoreLegacyContextLabels(store: Inventory, signal: AbortSignal) {
  for (const { entry, save } of store.rows()) {
    // Only editsClearRedaction can produce "context". Keep the exact ranges
    // it allowed. No body, withheld edit, or unchanged line can be restored.
    if (entry.withheld !== "context") continue;
    const data = await bodies(store, entry, signal);
    if ([data.old, data.new].some(bytes => oldAssignment.test(bytes.toString()))) continue;
    delete entry.withheld;
    entry.checks = entryChecks(entry, true, null);
    save();
  }
}

export async function indexEdits(source: Source, store: Inventory, context: 0 | 3, signal: AbortSignal,
  serial = false, worktree?: readonly WorktreeFile[], reviewer = false) {
  let expanded = 0, gaps = 0, single = source.count > 0 && source.count <= REVIEW_PROMPT_CAPS.changedPathRows;
  for (const pair of source.pairs()) {
    signal.throwIfAborted();
    const { path, oldMode, newMode } = pair;
    const data = path ? await bodies(store, pair, signal) : null;
    const gitlink = oldMode === "160000" || newMode === "160000";
    const gap = !data ? "policy" : gitlink ? "gitlink" : classify(data.old) ?? classify(data.new);
    if (gap && !reviewer) gaps++;
    expanded += (data?.old.length ?? 0) + (data?.new.length ?? 0);
    if (expanded > 1024 ** 3) throw new InventoryGap("quota", pair.id);
    single &&= !gap && expanded <= diffLimit && pair.status !== "T" && /^[\w./ -]+$/.test(path!);
    const checks = entryChecks(pair, reviewer, gap);
    const entry: Entry = {
      ...pair, oldBytes: data && oldMode !== "160000" ? data.old.length : null,
      newBytes: data && newMode !== "160000" ? data.new.length : null,
      oldDigest: data && oldMode !== "160000" && oldMode !== "000000" ? sha256(data.old) : null,
      newDigest: data && newMode !== "160000" && newMode !== "000000" ? sha256(data.new) : null,
      gap, group: sha256(path?.split("/").slice(0, -1).join("/") ?? pair.id), checks, removedDeclarations: [], ranges: [], replacement: false,
    };
    if (reviewer && gap) {
      // Never send a denied path to the reviewer or use it as a Git pathspec.
      // A colon cannot occur in an approved path.
      entry.path ??= ":withheld-" + entry.id;
      entry.gap = null;
      entry.withheld = "body";
      entry.checks = ["omitted", gap];
      if (gap === "redaction" && data && entry.status === "M" && entry.oldId !== entry.newId &&
          data.old.length + data.new.length <= diffLimit) {
        const text = await patchText(source, [entry.oldId, entry.newId], 0);
        if (text !== null) {
          await replay(source, entry, data, text);
          if (editsClearRedaction(entry, data)) {
            entry.withheld = "context";
            entry.checks = ["unchanged context withheld"];
          } else entry.ranges = [];
        }
      }
    } else if (data && gap === "redaction") replacement(entry, data);
    store.insert(entry);
  }
  const patch = single ? await singlePatch(source, context, store.entries()) : null;
  let ranges = 0, replaced = false;
  for (const { entry, save } of store.rows()) {
    signal.throwIfAborted();
    if (entry.gap || (entry.oldId === entry.newId && entry.status !== "T")) continue;
    if (entry.withheld === "body") continue;
    const data = await bodies(store, entry, signal);
    if (patch) await replay(source, entry, data, patch.sections.get(entry.id)!);
    else if (!entry.withheld) {
      // If the aggregate overflowed, keep precise edits for other files. Do not
      // regenerate an over-limit patch when this was its only file.
      const perFile = entry.status === "M" && data.old.length + data.new.length <= diffLimit &&
        !(single && source.count === 1);
      const text = perFile ? await patchText(source, [entry.oldId, entry.newId], context) : null;
      if (text === null) replacement(entry, data);
      else await replay(source, entry, data, text);
    }
    const names = { old: new Set<string>(), new: new Set<string>() };
    const overflowNames = { old: new Set<string>(), new: new Set<string>() };
    const omittedNames = { old: new Set<string>(), new: new Set<string>() };
    const changedBytes = { old: 0, new: 0 };
    const codeFile = supportsCodeDeclarations(entry.path);
    const masked: Partial<Record<Core["side"], string>> = {};
    for (const r of entry.ranges) {
      if (serial) {
        // Count unchanged bytes once on the verified ranges, before packing
        // or subdividing. Both sides of a replacement share this offset.
        r.edit = r.start - changedBytes[r.side];
        changedBytes[r.side] += r.end - r.start;
      }
      if (reviewer || !codeFile) continue;
      // Lexical hints for consumer searches cannot prove absence.
      if (!serial && (r.side !== "old" || entry.removedDeclarations.length >= 32)) continue;
      const seeds = r.side === "old" ? entry.removedDeclarations : entry.addedDeclarations ??= [];
      const whole = masked[r.side] ??= maskStringsAndComments(data[r.side]);
      // Only match module-level or exported declarations, never indented local
      // const/let bindings or prose inside comments/strings.
      const lineStartOffset = r.start > 0 && data[r.side][r.start - 1] !== 10
        ? (whole.indexOf("\n", r.start) < 0 ? r.end : whole.indexOf("\n", r.start) + 1)
        : r.start;
      const changed = lineStartOffset < r.end ? whole.slice(lineStartOffset, r.end) : "";
      const declaration = /^([ \t]*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?|(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?)(?:class|function\*?|const|let|def|interface|type|enum)\s+([a-zA-Z_$][\w$]{0,127})(?![\w$])/gm;
      // Bound mandatory seeded search terms per side without aborting the review:
      // declarations past the 32-name cap are surfaced in advisorySearches.
      for (const match of changed.matchAll(declaration)) {
        const prefix = match[1]!;
        const name = match[2]!;
        const offset = lineStartOffset + match.index + prefix.length;
        const nameEnd = lineStartOffset + match.index + match[0].length;
        if (serial) {
          if ((!names[r.side].has(name) && names[r.side].size >= declarationLimit) || seeds.length >= declarationLimit * rangeLimit) {
            if (!names[r.side].has(name) && !overflowNames[r.side].has(name)) {
              if (overflowNames[r.side].size < overflowDeclarationLimit) {
                overflowNames[r.side].add(name);
                (entry.overflowDeclarations ??= []).push({ side: r.side, name, offset, nameEnd });
              } else if (!omittedNames[r.side].has(name)) {
                omittedNames[r.side].add(name);
                entry.omittedDeclarations = (entry.omittedDeclarations ?? 0) + 1;
              }
            }
            continue;
          }
          names[r.side].add(name);
        }
        if (serial && r.side === "old" && r.end - r.start > declarationWindowBytes) {
          // The latin1 match indices are byte offsets. Keep the complete name
          // even when a long whitespace run separates it from the keyword.
          const start = Math.max(r.start, nameEnd - declarationWindowBytes, offset - 64);
          entry.removedDeclarations.push({ name, offset, nameEnd, window: { start, end: Math.min(r.end, start + declarationWindowBytes) } });
        } else if (serial) seeds.push({ name, offset, nameEnd });
        else entry.removedDeclarations.push({ name, offset });
        if (!serial && seeds.length === 32) break;
      }
    }
    replaced ||= entry.replacement;
    ranges += entry.ranges.length;
    save();
  }
  if (serial && !reviewer && !gaps) await indexSearchHits(store, signal, worktree);
  return { gaps, patch: !replaced && ranges <= 8192 ? patch?.text : undefined };
}
