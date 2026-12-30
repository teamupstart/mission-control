import { createHash } from "node:crypto";
import { INSPECTOR_UNIT_SATURATION, type LocalInspectorFinding } from "@shared/inspector-review.ts";
import { INSPECTOR_UNIT_QUERY_BYTES, PERSONA_WORKLOAD_PROMPT_CHARS } from "@shared/repository-access.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { buildInspectorUnitPrompt, buildLocalReviewPrompt, REVIEW_PROMPT_CAPS } from "../inspector/prompt.ts";
import { DEFAULT_DIFF_BYTES, resolveMaxDiffBytes } from "../inspector/review-core.ts";
import { scrubCodeSecrets } from "../util/scrub-secrets.ts";
import { sha256 } from "./repository-artifact/format.ts";
import { cleanCrlf } from "./repository-artifact/line-endings.ts";
import { enumerate, InventoryGap, openInventory, type Inventory, type Subject, type Core, type Entry } from "./local-inspector-inventory.ts";
import { bodies, core, indexEdits } from "./local-inspector-edits.ts";
import { contentItem, renderAssignment, serialCapacity, sizingDigest, type ReviewCapacity } from "./local-inspector-assignment.ts";

interface PlanInput extends Subject {
  model: string;
  goal: string;
  round: number;
  open: readonly LocalInspectorFinding[];
  context?: 0 | 3;
  reviewerEvidence?: string;
}

// Serial dispatch fixes the tool and reply limits. Only the trusted context
// window is configurable. Standalone Phase 1 planning retains its own reserves.
type Options = PlanInput & (
  | { serial: true; capacity?: ReviewCapacity }
  | { serial?: false; capacity?: { window: number; tools: number; reasoning: number; reply: number } }
);

function framing(input: Options) {
  const reviewer = input.reviewerEvidence !== undefined;
  const capacity = input.serial ? serialCapacity(input.capacity, input.model)
    : { ...(input.capacity ?? { window: 128_000, tools: 32_000, reasoning: 16_000, reply: 8_000 }),
        queryBytes: INSPECTOR_UNIT_QUERY_BYTES };
  const { window, tools, reasoning, reply, queryBytes } = capacity;
  const available = window - tools - reasoning - reply;
  const cap = resolveMaxDiffBytes(input.model);
  if (![cap, window, tools, reasoning, reply, available].every(n => Number.isSafeInteger(n) && n > 0))
    throw new InventoryGap("capacity");
  if (input.open.length > 2000 || input.goal.length > PERSONA_WORKLOAD_PROMPT_CHARS) throw new InventoryGap("quota");
  let remaining = PERSONA_WORKLOAD_PROMPT_CHARS;
  for (const f of input.open) {
    remaining -= f.fingerprint.length + f.path.length + f.title.length + f.body.length;
    if (remaining < 0) throw new InventoryGap("quota");
    if (!approvedPath(f.path)) throw new InventoryGap("policy");
  }
  const prior = { goal: input.goal, round: input.round, open: input.open.map(f => ({ ...f })) };
  const render = (diff: string, changedPaths: string[]) => input.serial
    ? buildInspectorUnitPrompt({ ...prior, diff, changedPaths, reviewerEvidence: input.reviewerEvidence })
    : buildLocalReviewPrompt({ ...prior, diff, changedPaths }).prompt;
  const frame = render("", []);
  const budget = Math.min(available - Buffer.byteLength(frame), PERSONA_WORKLOAD_PROMPT_CHARS - frame.length);
  if (budget <= 0) throw new InventoryGap("capacity");
  // Bind the resolved budget once. Dispatch and synthesis reuse this exact
  // renderer, even if the caller's capacity object later changes.
  const assignmentFor = renderAssignment.bind(null, available, reviewer);
  const pathLimit = reviewer ? 16 : input.serial ? 8 : REVIEW_PROMPT_CAPS.changedPathRows;
  const rangeLimit = input.serial ? 64 : 4096;
  function unit(store: Inventory, n: number, diff: string, entries: Entry[], ranges: Core[], limit: number,
    worktreeAnchors?: Record<string, number>, single = false) {
    const patchBytes = Buffer.byteLength(diff);
    if (patchBytes > limit || (input.serial && (entries.length > pathLimit || ranges.length > rangeLimit))) return;
    const prompt = render(diff, entries.map(e => e.path!));
    const base = { n, ranges, worktreeAnchors };
    const items = input.serial ? entries.map(entry => contentItem({ ...base, root: sizingDigest }, entry, reviewer)) : undefined;
    if (items && !reviewer) {
      // Each source owes a disposition for every hit, even when it can share
      // the search itself with another source. A full list is already saturated.
      // A split never narrows the reader's search to the current unit.
      let interactions = 0;
      for (const item of items) for (const [i, query] of item.searches.entries()) {
        interactions += store.searchHits(query) * (item.searchEdits?.[i]?.length || 1);
        if (interactions >= INSPECTOR_UNIT_SATURATION) return;
      }
    }
    const assignment = items ? assignmentFor(prompt, single ? "single" : "content", items) : undefined;
    const sizing = { patchBytes, ...(assignment?.sizing ?? { promptChars: prompt.length,
      transportBytes: Buffer.byteLength(JSON.stringify({ prompt })), tokenBound: Buffer.byteLength(prompt) }),
      reservedTokens: tools + reasoning + reply };
    if (assignment ? assignment.gap : sizing.promptChars > PERSONA_WORKLOAD_PROMPT_CHARS || sizing.tokenBound > available) return;
    return { n, prompt, sizing, ids: entries.map(e => e.id), ranges, ...(worktreeAnchors && { worktreeAnchors }) };
  }
  return { unit, assignmentFor, serial: input.serial, cap, budget, pathLimit, rangeLimit, capacity: { window, tools, reasoning, reply }, queryBytes, frame, prior };
}
type Frame = ReturnType<typeof framing>;
type Packed = NonNullable<ReturnType<Frame["unit"]>>;
export type ReviewUnit = Packed & { root: string };

export function canSplitInspectorUnit(unit: ReviewUnit) {
  const range = unit.ranges[0];
  return unit.ids.length > 1 || unit.ranges.length > 1 || Boolean(range && range.end - range.start >= 256);
}

function* pages(store: Inventory) {
  let page: Entry[] = [], size = 0;
  for (const entry of store.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (page.length && (page.length === 128 || size + bytes > 1 << 20)) {
      yield page;
      page = [];
      size = 0;
    }
    page.push(entry);
    size += bytes;
  }
  if (page.length) yield page;
}

type Projections = Map<string, { blob: string; expected: string }>;

// A whole edit may fit the patch budget but exceed the rendered assignment
// budget. Search only within one edit, and never split a UTF-8 character.
function fittingEnd(bytes: Buffer, start: number, upper: number, fits: (to: number) => boolean) {
  let lo = start + 1, hi = upper, best = start;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    let cut = mid;
    while (cut > start && (bytes[cut]! & 0xc0) === 0x80) cut--;
    // A midpoint inside the first character says nothing about whether
    // that character fits. Its first legal end is still to the right.
    if (cut === start) {
      lo = mid + 1;
      continue;
    }
    if (fits(cut)) {
      best = cut;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const newline = bytes.subarray(start, best).lastIndexOf(10);
  return newline < 0 ? best : start + newline + 1;
}

// The aggregate Git patch has already been replayed. Otherwise take contiguous units
// in raw path order, preferring whole edits, then lines, then UTF-8 boundaries.
async function* pack(store: Inventory, frame: Frame, patch: string | undefined, signal: AbortSignal,
  projections: Projections, count: number) {
  async function translation(id: string) {
    const projection = projections.get(id);
    if (projection) return worktreeOffsets(await store.read("blob", projection.blob, signal), projection.expected, id);
  }
  if (patch !== undefined && Buffer.byteLength(patch) <= frame.cap && (!frame.serial || count <= frame.pathLimit)) {
    const all = [...store.entries()];
    let anchors: Record<string, number> | undefined;
    for (const entry of all) {
      if (!projections.has(entry.id)) continue;
      const offset = await translation(entry.id);
      if (offset) (anchors ??= {})[entry.id] = offset(entry.ranges.find(r => r.side === "new")?.start ?? 0);
    }
    const whole = frame.unit(store, 1, patch, all, all.flatMap(e => e.ranges), frame.cap, anchors, true);
    if (whole) {
      yield whole;
      return;
    }
  }
  const cap = Math.min(frame.cap, DEFAULT_DIFF_BYTES);
  const paths = new Map<string, Entry>();
  let ranges: Core[] = [], diff = "", used = 0, overhead = 0, n = 0;
  let accepted: Packed | undefined;
  function flush() {
    const unit = frame.serial ? accepted : frame.unit(store, n + 1, diff, [...paths.values()], ranges, cap);
    if (!unit) throw new InventoryGap("unsplittable");
    n++;
    accepted = undefined;
    paths.clear();
    ranges = [];
    diff = "";
    used = overhead = 0;
    return unit;
  }
  for (const entry of store.entries()) {
    signal.throwIfAborted();
    const data = entry.ranges.length ? await bodies(store, entry, signal) : undefined;
    const offset = await translation(entry.id);
    const path = entry.path!;
    for (const span of entry.ranges.length ? entry.ranges : [null]) {
      let start = span?.start ?? 0, line = span?.line ?? 0;
      const end = span?.end ?? 0, bytes = span ? data![span.side] : Buffer.alloc(0);
      do {
        signal.throwIfAborted();
        const extra = paths.has(entry.id) ? 0 : Buffer.byteLength(path) + 3;
        const headerFor = (to: number) => (extra ? "File " + JSON.stringify(path) + " " + entry.status + " " + entry.oldMode + " -> " + entry.newMode + "\n" : "")
          + (span ? span.side + " line " + line + " bytes [" + start + "," + to + ")\n" : "");
        const room = frame.serial ? Math.min(cap, frame.budget) - used
          : Math.min(cap, frame.budget - overhead - extra) - used - Buffer.byteLength(headerFor(end)) - 1;
        if (diff && (room < end - start || (extra && paths.size === frame.pathLimit) || ranges.length >= frame.rangeLimit)) {
          yield flush();
          continue;
        }
        if (room < 0) throw new InventoryGap("unsplittable", entry.id);
        let stop = Math.min(end, start + room);
        const append = (to: number) => headerFor(to) + bytes.toString("utf8", start, to) + "\n";
        if (frame.serial) {
          const entries = [...paths.values()];
          if (extra) entries.push(entry);
          let anchors = accepted?.worktreeAnchors;
          if (offset) {
            const first = ranges.find(r => r.entryId === entry.id && r.side === "new");
            anchors = { ...anchors, [entry.id]: offset(first?.start ?? (span?.side === "new" ? start : 0)) };
          }
          const trial = (to: number) => {
            const pieces = span ? [...ranges, { ...core(entry.id, span.side, bytes, start, to, line), edit: span.edit }] : ranges;
            const single = !n && entries.length === count && (!span || span === entry.ranges.at(-1)) && to === end;
            return frame.unit(store, n + 1, diff + append(to), entries, pieces, cap, anchors, single);
          };
          let candidate = stop === end ? trial(end) : undefined;
          if (!candidate && diff) {
            yield flush();
            continue;
          }
          if (!candidate && span) {
            stop = fittingEnd(bytes, start, Math.min(stop, end - 1), to => !!trial(to));
            if (stop > start) candidate = trial(stop);
          }
          if (!candidate) throw new InventoryGap("unsplittable", entry.id);
          accepted = candidate;
          ranges = candidate.ranges;
        } else {
          if (stop < end) {
            const newline = bytes.subarray(start, stop).lastIndexOf(10);
            if (newline >= 0) stop = start + newline + 1;
            else while (stop > start && (bytes[stop]! & 0xc0) === 0x80) stop--;
          }
          if (span) {
            if (stop <= start) throw new InventoryGap("unsplittable", entry.id);
            ranges.push(core(entry.id, span.side, bytes, start, stop, line));
          }
        }
        paths.set(entry.id, entry);
        overhead += extra;
        const chunk = append(stop);
        diff += chunk;
        used += Buffer.byteLength(chunk);
        if (span) line += ranges.at(-1)!.lines;
        start = stop;
      } while (start < end || !paths.has(entry.id));
    }
  }
  if (diff) yield flush();
}

// Only the sealed comparison may supply ranges. For a normalized path, prove
// the entire raw blob cleans to that exact projection before translating any
// offsets. Packed ranges arrive in order, including pieces of a split line.
function worktreeOffsets(raw: Buffer, expected: string, id: string) {
  if (sha256(cleanCrlf(raw)) !== expected) throw new InventoryGap("incompatible", id);
  let pos = 0, projected = 0;
  return (start: number) => {
    // Old-only units use the first surviving byte as their worktree anchor.
    if (start === 0) return raw[0] === 13 && raw[1] === 10 ? 1 : 0;
    while (pos < raw.length) {
      if (raw[pos] === 13 && raw[pos + 1] === 10) pos++;
      if (projected === start) return pos;
      projected++;
      pos++;
    }
    throw new InventoryGap("incompatible", id);
  };
}

// Reconcile the packed stream against the independently indexed extents, including
// metadata-only entries. This happens before exposing even the first input.
function ownership(store: Inventory) {
  const rows = store.entries();
  let current: Entry | undefined, index = 0, offset = 0;
  function finishEntry() {
    if (current && index !== current.ranges.length) throw new InventoryGap("patch", current.id);
  }
  return {
    accept(unit: Packed) {
      let i = 0;
      for (const id of unit.ids) {
        if (current?.id !== id) {
          finishEntry();
          const next = rows.next();
          current = next.done ? undefined : next.value;
          if (!current || current.id !== id) throw new InventoryGap("patch", id);
          index = 0;
          offset = current.ranges[0]?.start ?? 0;
        } else if (index === current.ranges.length) throw new InventoryGap("patch", id);
        while (unit.ranges[i]?.entryId === id) {
          const part = unit.ranges[i++]!, full = current.ranges[index];
          if (!full || part.side !== full.side || part.edit !== full.edit || part.start !== offset || part.end <= offset || part.end > full.end)
            throw new InventoryGap("patch", id);
          offset = part.end === full.end ? current.ranges[++index]?.start ?? 0 : part.end;
        }
      }
      if (i !== unit.ranges.length) throw new InventoryGap("patch");
    },
    finish() {
      finishEntry();
      if (!rows.next().done) throw new InventoryGap("patch");
    },
  };
}

function planned(store: Inventory, root: string, count: number, gaps: number, unitCount: number,
  assignmentFor: Frame["assignmentFor"], queryBytes: number, generate: () => AsyncGenerator<Packed>, bytes: number, tokenBound: number,
  split: (unit: ReviewUnit, entries: Entry[]) => Promise<ReviewUnit[]>) {
  return {
    kind: gaps ? "incomplete" as const : "planned" as const,
    version: 1 as const, root, count, gaps, unitCount, bytes, tokenBound, queryBytes, split, assignmentFor, close: store.close,
    pages: () => pages(store),
    async *units() {
      let seen = 0;
      for await (const unit of generate()) {
        if (++seen !== unit.n || !store.matchesUnit(unit)) throw new InventoryGap("object");
        yield { ...unit, root };
      }
      if (seen !== unitCount) throw new InventoryGap("object");
    },
    // Input equality only. No provider evidence, verdict, or publication authority.
    matchesPlan(units: Iterable<ReviewUnit>) {
      const seen = new Set<number>();
      for (const { root: scope, ...unit } of units) {
        if (scope !== root || seen.has(unit.n) || !store.matchesUnit(unit)) return false;
        seen.add(unit.n);
      }
      return gaps === 0 && seen.size === unitCount;
    },
  };
}

/** The caller holds the verified lease through iteration and closes the temporary index. */
export async function planLocalInspector(input: Options) {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(600_000)]);
  let store: Inventory | undefined;
  try {
    const frame = framing(input);
    signal.throwIfAborted();
    const index = store = openInventory(input);
    const context = input.context ?? 3;
    const hash = createHash("sha256").update(JSON.stringify([1, input.submissionId, input.artifactDigest,
      input.comparison.baseRef, input.comparison.baseTip, input.comparison.mergeBase, input.reviewedCommit,
      input.publicationTree, input.lease.descriptor.policyVersion, input.model, frame.capacity, frame.cap,
      context, frame.prior.goal, frame.prior.round, frame.frame, frame.prior.open]));
    const source = await enumerate({ ...input, signal }, index);
    const { gaps, patch } = await indexEdits(source, index, context, signal, frame.serial, input.lease.descriptor.worktree, input.reviewerEvidence !== undefined);
    const view = input.lease.descriptor;
    const raw = frame.serial && view.worktreeTree !== input.publicationTree
      ? new Map(view.worktree.map(file => [file.path, file.blob])) : undefined;
    const projections: Projections = new Map();
    for (const entry of index.entries()) {
      hash.update(sha256(JSON.stringify(entry)));
      if (!raw || gaps || entry.withheld === "body" || !entry.path || !entry.newDigest) continue;
      const blob = raw.get(entry.path);
      if (!blob) throw new InventoryGap("incompatible", entry.id);
      if (blob !== entry.newId) projections.set(entry.id, { blob, expected: entry.newDigest });
    }
    async function* generate(abort: AbortSignal) {
      abort.throwIfAborted();
      if (gaps) return;
      for await (const unit of pack(index, frame, patch, abort, projections, source.count)) {
        if (scrubCodeSecrets(unit.prompt) !== unit.prompt) throw new InventoryGap("redaction");
        yield unit;
      }
    }
    const check = ownership(index);
    let unitCount = 0, bytes = 0, tokenBound = 0;
    for await (const unit of generate(signal)) {
      if (++unitCount > 100_000) throw new InventoryGap("quota");
      bytes += unit.sizing.patchBytes;
      tokenBound += unit.sizing.tokenBound;
      check.accept(unit);
      hash.update(index.recordUnit(unit));
    }
    if (!gaps) check.finish();
    signal.throwIfAborted();
    return planned(index, hash.digest("hex"), source.count, gaps, unitCount, frame.assignmentFor, frame.queryBytes,
      () => generate(input.serial ? input.signal : AbortSignal.any([input.signal, AbortSignal.timeout(600_000)])), bytes, tokenBound, async (unit, entries) => {
        // One subdivision only, from the verified parent extents, never by
        // cutting its rendered text. Preserve metadata and raw CRLF anchors.
        const spans = entries.flatMap<{ entry: Entry; range: Core | null }>(entry => {
          const ranges = unit.ranges.filter(r => r.entryId === entry.id);
          return ranges.length ? ranges.map(range => ({ entry, range })) : [{ entry, range: null }];
        });
        if (spans.length === 1) {
          const { entry, range } = spans[0]!;
          if (!range || !canSplitInspectorUnit(unit)) throw new InventoryGap("unsplittable", entry.id);
          const data = (await bodies(index, entry, input.signal))[range.side];
          let mid = Math.floor((range.start + range.end) / 2);
          while ((data[mid]! & 0xc0) === 0x80) mid--;
          const left = { ...core(entry.id, range.side, data, range.start, mid, range.line), edit: range.edit };
          const right = { ...core(entry.id, range.side, data, mid, range.end, range.line + left.lines), edit: range.edit };
          spans.splice(0, 1, { entry, range: left }, { entry, range: right });
        }
        const mid = Math.ceil(spans.length / 2);
        const parts: ReviewUnit[] = [];
        for (const side of [spans.slice(0, mid), spans.slice(mid)]) {
          const subset = [...new Set(side.map(s => s.entry))];
          const ranges = side.flatMap(s => s.range ? [s.range] : []);
          const anchors: Record<string, number> = {};
          let diff = "";
          for (const entry of subset) {
            const projection = projections.get(entry.id);
            if (projection) anchors[entry.id] = worktreeOffsets(await index.read("blob", projection.blob, input.signal),
              projection.expected, entry.id)(ranges.find(r => r.entryId === entry.id && r.side === "new")?.start ?? 0);
            const data = entry.ranges.length ? await bodies(index, entry, input.signal) : undefined;
            diff += "File " + JSON.stringify(entry.path) + " " + entry.status + " " + entry.oldMode + " -> " + entry.newMode + "\n";
            for (const r of ranges.filter(r => r.entryId === entry.id))
              diff += r.side + " line " + r.line + " bytes [" + r.start + "," + r.end + ")\n" +
                data![r.side].toString("utf8", r.start, r.end) + "\n";
          }
          const child = frame.unit(index, unit.n, diff, subset, ranges, frame.cap, anchors);
          if (!child || child.sizing.tokenBound >= unit.sizing.tokenBound) throw new InventoryGap("unsplittable");
          parts.push({ ...child, root: unit.root });
        }
        return parts;
      });
  } catch (error) {
    store?.close();
    const gap = signal.aborted ? new InventoryGap("deadline", error instanceof InventoryGap ? error.entryId : undefined) :
      error instanceof InventoryGap ? error :
      new InventoryGap(error instanceof RangeError || (error as { errcode?: number } | null)?.errcode === 13 ? "quota" : "enumeration");
    return { kind: "refused" as const, reason: gap.reason, entryId: gap.entryId };
  }
}
