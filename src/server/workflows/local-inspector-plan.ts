import { createHash } from "node:crypto";
import type { LocalInspectorFinding } from "@shared/inspector-review.ts";
import { PERSONA_WORKLOAD_PROMPT_CHARS } from "@shared/repository-access.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { buildLocalReviewPrompt, REVIEW_PROMPT_CAPS } from "../inspector/prompt.ts";
import { DEFAULT_DIFF_BYTES, resolveMaxDiffBytes } from "../inspector/review-core.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
import { sha256 } from "./repository-artifact/format.ts";
import { enumerate, InventoryGap, openInventory, type Inventory, type Subject, type Core, type Entry } from "./local-inspector-inventory.ts";
import { bodies, core, indexEdits } from "./local-inspector-edits.ts";

interface Options extends Subject {
  model: string;
  goal: string;
  round: number;
  open: readonly LocalInspectorFinding[];
  context?: 0 | 3;
  /** Trusted capacity. A conservative one token per UTF-8 byte is charged for prompt content. */
  capacity?: { window: number; tools: number; reasoning: number; reply: number };
}

function framing(input: Options) {
  const capacity = input.capacity ?? { window: 128_000, tools: 32_000, reasoning: 16_000, reply: 8_000 };
  const { window, tools, reasoning, reply } = capacity;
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
  const render = (diff: string, changedPaths: string[]) => buildLocalReviewPrompt({ ...prior, diff, changedPaths }).prompt;
  const frame = render("", []);
  const budget = Math.min(available - Buffer.byteLength(frame), PERSONA_WORKLOAD_PROMPT_CHARS - frame.length);
  if (budget <= 0) throw new InventoryGap("capacity");
  const unit = (n: number, diff: string, paths: string[], ids: string[], ranges: Core[], limit: number) => {
    const prompt = render(diff, paths);
    const sizing = { patchBytes: Buffer.byteLength(diff), promptChars: prompt.length,
      transportBytes: Buffer.byteLength(JSON.stringify({ prompt })), tokenBound: Buffer.byteLength(prompt),
      reservedTokens: tools + reasoning + reply };
    if (sizing.patchBytes > limit || sizing.promptChars > PERSONA_WORKLOAD_PROMPT_CHARS || sizing.tokenBound > available)
      throw new InventoryGap("unsplittable");
    if (scrubSecrets(prompt) !== prompt) throw new InventoryGap("redaction");
    return { n, prompt, sizing, ids, ranges };
  };
  return { unit, cap, budget, capacity: { window, tools, reasoning, reply }, frame, prior };
}
type Frame = ReturnType<typeof framing>;
type Packed = ReturnType<Frame["unit"]>;
export type ReviewUnit = Packed & { root: string };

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

// The aggregate Git patch has already been replayed. Otherwise take contiguous units
// in raw path order, preferring whole edits, then lines, then UTF-8 boundaries.
async function* pack(store: Inventory, frame: Frame, patch: string | undefined, signal: AbortSignal) {
  if (patch !== undefined && Buffer.byteLength(patch) <= frame.cap) {
    const all = [...store.entries()];
    try {
      yield frame.unit(1, patch, all.map(e => e.path!), all.map(e => e.id), all.flatMap(e => e.ranges), frame.cap);
      return;
    } catch (error) {
      if (!(error instanceof InventoryGap && error.reason === "unsplittable")) throw error;
    }
  }
  const cap = Math.min(frame.cap, DEFAULT_DIFF_BYTES);
  let paths = new Map<string, string>(), ranges: Core[] = [], diff = "", used = 0, overhead = 0, n = 0;
  function flush() {
    const unit = frame.unit(++n, diff, [...paths.values()], [...paths.keys()], ranges, cap);
    paths = new Map();
    ranges = [];
    diff = "";
    used = overhead = 0;
    return unit;
  }
  for (const entry of store.entries()) {
    signal.throwIfAborted();
    const data = await bodies(store, entry, signal);
    const path = entry.path!;
    for (const span of entry.ranges.length ? entry.ranges : [null]) {
      let start = span?.start ?? 0, line = span?.line ?? 0;
      const end = span?.end ?? 0, bytes = span ? data[span.side] : Buffer.alloc(0);
      do {
        signal.throwIfAborted();
        const extra = paths.has(entry.id) ? 0 : Buffer.byteLength(path) + 3;
        const headerFor = (to: number) => (extra ? "File " + JSON.stringify(path) + " " + entry.status + " " + entry.oldMode + " -> " + entry.newMode + "\n" : "")
          + (span ? span.side + " line " + line + " bytes [" + start + "," + to + ")\n" : "");
        const room = Math.min(cap, frame.budget - overhead - extra) - used - Buffer.byteLength(headerFor(end)) - 1;
        if (diff && (room < end - start || (extra && paths.size === REVIEW_PROMPT_CAPS.changedPathRows) || ranges.length >= 4096)) {
          yield flush();
          continue;
        }
        if (room < 0) throw new InventoryGap("unsplittable", entry.id);
        let stop = Math.min(end, start + room);
        if (stop < end) {
          const newline = bytes.subarray(start, stop).lastIndexOf(10);
          if (newline >= 0) stop = start + newline + 1;
          else while (stop > start && (bytes[stop]! & 0xc0) === 0x80) stop--;
        }
        const header = headerFor(stop);
        if (span) {
          if (stop <= start) throw new InventoryGap("unsplittable", entry.id);
          const piece = core(entry.id, span.side, bytes, start, stop, line);
          ranges.push(piece);
          line += piece.lines;
        }
        paths.set(entry.id, path);
        overhead += extra;
        diff += header + bytes.toString("utf8", start, stop) + "\n";
        used += Buffer.byteLength(header) + stop - start + 1;
        start = stop;
      } while (start < end || !paths.has(entry.id));
    }
  }
  if (diff) yield flush();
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
          if (!full || part.side !== full.side || part.start !== offset || part.end <= offset || part.end > full.end)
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
  generate: () => AsyncGenerator<Packed>) {
  return {
    kind: gaps ? "incomplete" as const : "planned" as const,
    version: 1 as const, root, count, gaps, unitCount, close: store.close,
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
    const { gaps, patch } = await indexEdits(source, index, context, signal);
    for (const entry of index.entries()) hash.update(sha256(JSON.stringify(entry)));
    async function* generate(abort: AbortSignal) {
      abort.throwIfAborted();
      if (!gaps) yield* pack(index, frame, patch, abort);
    }
    const check = ownership(index);
    let unitCount = 0;
    for await (const unit of generate(signal)) {
      if (++unitCount > 100_000) throw new InventoryGap("quota");
      check.accept(unit);
      hash.update(index.recordUnit(unit));
    }
    if (!gaps) check.finish();
    signal.throwIfAborted();
    return planned(index, hash.digest("hex"), source.count, gaps, unitCount,
      () => generate(AbortSignal.any([input.signal, AbortSignal.timeout(600_000)])));
  } catch (error) {
    store?.close();
    const gap = signal.aborted ? new InventoryGap("deadline", error instanceof InventoryGap ? error.entryId : undefined) :
      error instanceof InventoryGap ? error :
      new InventoryGap(error instanceof RangeError || (error as { errcode?: number } | null)?.errcode === 13 ? "quota" : "enumeration");
    return { kind: "refused" as const, reason: gap.reason, entryId: gap.entryId };
  }
}
