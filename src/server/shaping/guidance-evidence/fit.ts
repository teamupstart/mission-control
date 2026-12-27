import { GUIDANCE_LIMITS, type GuidanceComponent, type GuidanceEvidence, type GuidanceSignal } from "@shared/guidance-matching.ts";
import { clipBytes } from "./scrub.ts";

/**
 * Fitting the package to its budgets. Sizes are the bytes of the JSON actually serialized,
 * escapes and punctuation included, so a budget is a statement about the wire and not about
 * characters. Whole items are dropped, lowest priority first, and what was dropped is counted.
 */

const BUDGET = GUIDANCE_LIMITS.evidenceBudget;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/* ------------------------------------------------------------------------------ text */

export interface FittedText {
  summary?: string;
  description?: string;
}

/**
 * The summary and description inside the text budget. The reviewed description goes first: a human
 * wrote and confirmed it. The summary then loses whole trailing lines until it fits.
 */
export function fitText(summary: string | undefined, description: string | undefined): FittedText {
  const out: FittedText = {};
  let remaining = BUDGET.text;
  if (description !== undefined && description !== "") {
    const clipped = clipBytes(description, GUIDANCE_LIMITS.descriptionBytes);
    // `,"description":` is 15 bytes.
    let fitted = clipped;
    while (fitted !== "" && jsonBytes(fitted) + 15 > remaining) fitted = clipBytes(fitted, Math.floor(Buffer.byteLength(fitted) * 0.9));
    if (fitted !== "") { out.description = fitted; remaining -= jsonBytes(fitted) + 15; }
  }
  if (summary !== undefined && summary !== "") {
    // `,"summary":` is 12 bytes.
    const lines = summary.split("\n");
    while (lines.length > 0 && jsonBytes(lines.join("\n")) + 12 > remaining) lines.pop();
    let fitted = lines.join("\n");
    // A single line longer than the room is cut between characters, so one long line still contributes.
    if (fitted === "" && summary.trim() !== "") fitted = clipBytes(summary.split("\n")[0]!, Math.max(0, Math.floor((remaining - 12) / 2)));
    while (fitted !== "" && jsonBytes(fitted) + 12 > remaining) fitted = clipBytes(fitted, Math.floor(Buffer.byteLength(fitted) * 0.9));
    if (fitted.trim() !== "") out.summary = fitted.replace(/\s+$/, "");
  }
  return out;
}

/* --------------------------------------------------------------------------- signals */

export interface RankedSignal {
  signal: GuidanceSignal;
  /** Lower is kept first. */
  rank: number;
  /** Folder depth of the component, then the source path: ties break the same way every time. */
  depth: number;
}

const CORE_TYPES = new Set(["manifest", "language", "framework", "dependency"]);
/** Bytes held back for each type outside the core ones, so one large manifest cannot evict them all. */
const TYPE_FLOOR_BYTES = 400;
const FLOOR_TOTAL_BYTES = 2048;

function compareRanked(a: RankedSignal, b: RankedSignal): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.depth !== b.depth) return a.depth - b.depth;
  const left = `${a.signal.source}\u0000${a.signal.type}\u0000${a.signal.value}`;
  const right = `${b.signal.source}\u0000${b.signal.type}\u0000${b.signal.value}`;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The signals that fit the signals budget, in priority order. Each type that is not a core type
 * keeps a small reserved floor first; the rest of the room goes by rank, and the first signal that
 * does not fit ends the selection, so nothing lower in priority is kept over something higher.
 */
/** The most signals a package may carry (`GuidanceEvidenceSchema`). */
const MAX_SIGNALS = 512;

export function fitSignals(all: readonly RankedSignal[]): { kept: GuidanceSignal[]; omitted: number } {
  // Floors are reserved over every signal; only then does the schema's count ceiling cut the rest.
  const ordered = [...all].sort(compareRanked);
  // `"signals":` plus the comma before it, and the brackets.
  const base = 11 + 2;
  const budget = BUDGET.signals - base;
  const cost = (item: RankedSignal): number => jsonBytes(item.signal) + 1;
  const chosen = new Set<RankedSignal>();
  let used = 0;
  let reserved = 0;
  const floorTypes = [...new Set(ordered.filter((item) => !CORE_TYPES.has(item.signal.type)).map((item) => item.signal.type))].sort();
  for (const type of floorTypes) {
    let spent = 0;
    for (const item of ordered) {
      if (item.signal.type !== type) continue;
      const size = cost(item);
      if (spent + size > TYPE_FLOOR_BYTES || reserved + size > FLOOR_TOTAL_BYTES || used + size > budget || chosen.size >= MAX_SIGNALS) break;
      chosen.add(item);
      spent += size;
      reserved += size;
      used += size;
    }
  }
  for (const item of ordered) {
    if (chosen.has(item)) continue;
    const size = cost(item);
    if (used + size > budget || chosen.size >= MAX_SIGNALS) break;
    chosen.add(item);
    used += size;
  }
  const kept = ordered.filter((item) => chosen.has(item)).map((item) => item.signal);
  return { kept, omitted: all.length - kept.length };
}

/* ------------------------------------------------------------------------- structure */

export type StructureSection = GuidanceEvidence["structure"];

export interface StructureCandidate {
  rootNames: string[];
  directoryCounts: Array<{ path: string; files: number }>;
  /** Samples in priority order: one per first-party component before any second, test samples last. */
  samples: string[];
  /** Components in priority order, the root first. */
  components: GuidanceComponent[];
  /** Candidates already dropped before fitting, as counts. */
  alreadyOmitted: { samples: number; components: number; rootNames: number; directories: number };
}

const COMPONENT_CAP = 1900;
const DIRECTORY_CAP = 500;
const ROOT_NAME_CAP = 450;
const SAMPLE_FLOOR = 900;

/** Take items of `list` from `from` while their cost stays within `room`. Returns how many were taken. */
function takeWithin<T>(list: readonly T[], from: number, room: number, cost: (item: T) => number): { taken: number; used: number } {
  let taken = 0;
  let used = 0;
  while (from + taken < list.length) {
    const next = cost(list[from + taken]!);
    if (used + next > room) break;
    used += next;
    taken++;
  }
  return { taken, used };
}

/**
 * The structure section inside its budget. Components, then folder counts, then root names are
 * kept to a share each, any room they leave goes back to them, and samples take what is left with a
 * floor of their own, so none of the four can starve the rest.
 */
export function fitStructure(candidate: StructureCandidate): StructureSection {
  const omittedMax = { samples: 99999, components: 99999, rootNames: 99999, directories: 99999 };
  const empty: StructureSection = { rootNames: [], directoryCounts: [], samples: [], components: [], omitted: omittedMax };
  // `"structure":` plus the comma before it.
  const overhead = jsonBytes(empty) + 13;
  let remaining = BUDGET.structure - overhead;

  const itemCost = (item: unknown): number => jsonBytes(item) + 1;
  const counts = { components: 0, directories: 0, rootNames: 0, samples: 0 };
  const grab = (key: "components" | "directories" | "rootNames", list: readonly unknown[], cap: number): void => {
    const { taken, used } = takeWithin(list, counts[key], Math.min(cap, remaining), itemCost);
    counts[key] += taken;
    remaining -= used;
  };
  grab("components", candidate.components, COMPONENT_CAP);
  grab("directories", candidate.directoryCounts, DIRECTORY_CAP);
  grab("rootNames", candidate.rootNames, ROOT_NAME_CAP);

  const sampleDemand = candidate.samples.reduce((sum, path) => sum + itemCost(path), 0);
  const spill = (key: "components" | "directories" | "rootNames", list: readonly unknown[]): void => {
    // Recomputed for each spill, so the three together never eat the samples' reserve.
    const spillRoom = Math.max(0, remaining - Math.min(SAMPLE_FLOOR, sampleDemand));
    const { taken, used } = takeWithin(list, counts[key], spillRoom, itemCost);
    counts[key] += taken;
    remaining -= used;
  };
  spill("components", candidate.components);
  spill("directories", candidate.directoryCounts);
  spill("rootNames", candidate.rootNames);

  counts.samples = takeWithin(candidate.samples, 0, remaining, itemCost).taken;
  const section: StructureSection = {
    rootNames: candidate.rootNames.slice(0, counts.rootNames),
    directoryCounts: candidate.directoryCounts.slice(0, counts.directories),
    samples: candidate.samples.slice(0, counts.samples),
    components: candidate.components.slice(0, counts.components),
    omitted: {
      samples: candidate.alreadyOmitted.samples + candidate.samples.length - counts.samples,
      components: candidate.alreadyOmitted.components + candidate.components.length - counts.components,
      rootNames: candidate.alreadyOmitted.rootNames + candidate.rootNames.length - counts.rootNames,
      directories: candidate.alreadyOmitted.directories + candidate.directoryCounts.length - counts.directories,
    },
  };
  return section;
}

/** The serialized UTF-8 size of a whole package. */
export function evidenceSize(evidence: GuidanceEvidence): number {
  return jsonBytes(evidence);
}
