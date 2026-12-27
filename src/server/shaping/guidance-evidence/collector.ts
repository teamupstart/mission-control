import {
  GUIDANCE_LIMITS,
  GuidanceEvidenceSchema,
  type GuidanceEvidence,
  type GuidanceEvidencePolicy,
  type GuidanceSignal,
} from "@shared/guidance-matching.ts";
import {
  gatedFs,
  NODE_REPOSITORY_FILES_FS,
  readWorktreeFile,
  type RepositoryFilesFs,
} from "../builtin/repository-files.ts";
import { run as defaultRun } from "../../util/exec.ts";
import {
  apiDefinitionName,
  extractApiDefinition,
  extractManifest,
  hasOwnershipEntries,
  frameworkFor,
  isReadableManifest,
  isWorkspaceFile,
  languageOf,
  manifestKind,
  type ExtractedManifest,
  type ManifestKind,
} from "./extractors.ts";
import { evidenceSize, fitSignals, fitStructure, fitText, type RankedSignal } from "./fit.ts";
import { listTrackedInventory, type Inventory, type InventoryReason } from "./inventory.ts";
import { applyRule, ruleFilePaths } from "./rules.ts";
import { classifyPath, clipBytes, newFilteredCounts, safeValue, scrubText } from "./scrub.ts";
import {
  baseOf,
  componentView,
  dirOf,
  orderedComponents,
  pathRole,
  planComponents,
  selectSamples,
  summarizeRoot,
  type ComponentPlan,
} from "./structure.ts";
import { MEMBER_ROUNDS, resolveWorkspaces, type WorkspaceDeclaration } from "./workspaces.ts";

/**
 * The guidance evidence collector: one bounded, sanitized, deterministic package describing a
 * checked-out worktree, built only from git's tracked-file inventory and a small number of
 * protected reads. Setup and Gather both call `collectGuidanceEvidence`, so identical trees,
 * policies and inputs give byte-identical evidence.
 *
 * It never executes repository code, follows a link, walks the directory tree, writes anything,
 * logs anything, or throws: every limit and failure is coverage information in the package.
 */

export interface CollectGuidanceEvidenceInput {
  /** The real path of the worktree. */
  root: string;
  /** The repository's name, for the envelope. */
  repository: string;
  policy: GuidanceEvidencePolicy;
  /** The reviewed description, already validated by the caller. */
  description?: string;
  /** The time left for the call. No new I/O starts once it is aborted. */
  signal: AbortSignal;
  /** An extra bound, epoch milliseconds. */
  deadline?: number;
  /** Replacements for tests. */
  deps?: { run?: typeof defaultRun; fs?: RepositoryFilesFs; now?: () => number };
}

const REGULAR_MODES = new Set(["100644", "100755"]);
/** A read this small is not worth starting. */
const MIN_READ_BYTES = 512;
const API_READS = 16;
const API_PER_FOLDER = 2;
const OWNER_FILES = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"] as const;
const RULE_FILES_PER_ENTRY = 4;
const COMPACT_MANIFEST_READS = 8;
const LANGUAGE_SIGNALS_PER_COMPONENT = 2;

const COMPACT_ROLES = new Set<string>(["test", "e2e", "example"]);

/**
 * Ranks as they are finally compared. Signals from a test, e2e or example component follow the
 * first-party ones, and a signal that repeats an earlier one's type, value and role (the same
 * package in another workspace member) follows every first occurrence; repeated dependencies are
 * dropped, since only one source says the same thing.
 */
function finalizeRanks(candidates: readonly RankedSignal[]): RankedSignal[] {
  const ordered = [...candidates].sort((a, b) => a.depth - b.depth || (a.signal.source < b.signal.source ? -1 : a.signal.source > b.signal.source ? 1 : 0));
  const seen = new Set<string>();
  const out: RankedSignal[] = [];
  for (const item of ordered) {
    const { signal } = item;
    const key = `${signal.type}\u0000${signal.value}\u0000${signal.role ?? ""}`;
    const repeated = seen.has(key);
    seen.add(key);
    if (repeated && signal.type === "dependency") continue;
    const compact = signal.role !== undefined && COMPACT_ROLES.has(signal.role) ? 10 : 0;
    out.push({ ...item, rank: item.rank + compact + (repeated ? 20 : 0) });
  }
  return out;
}

function cleanRepository(repository: string, root: string): string {
  const scrubbed = scrubText(repository, newFilteredCounts(), [root]).replace(/\s+/g, " ").trim();
  return clipBytes(scrubbed.slice(0, 256), 256) || "repository";
}

/** A valid envelope that says no inventory could be read. */
function unavailable(repository: string, reason: InventoryReason, text: { summary?: string; description?: string } = {}): GuidanceEvidence {
  return {
    schema: 1,
    repository,
    scope: { source: "tracked-files", inventory: "unavailable", reason },
    coverage: {
      paths: 0, pathsListed: 0, inspected: 0, inspectLimited: false, parseErrors: 0, truncatedInputs: 0,
      untrackedExcluded: true, unresolvedWorkspaceGlobs: 0, memberLimitReached: false, signalsOmitted: 0, unreadableInputs: 0, extractionLimited: false,
    },
    ...(text.description ? { description: text.description } : {}),
    structure: { rootNames: [], directoryCounts: [], samples: [], components: [], omitted: { samples: 0, components: 0, rootNames: 0, directories: 0 } },
    signals: [],
    filtered: newFilteredCounts(),
  };
}

export async function collectGuidanceEvidence(input: CollectGuidanceEvidenceInput): Promise<GuidanceEvidence> {
  const repository = (() => {
    try { return cleanRepository(String(input.repository), String(input.root)); } catch { return "repository"; }
  })();
  try {
    const evidence = await collect(input, repository);
    const checked = GuidanceEvidenceSchema.safeParse(evidence);
    if (checked.success && evidenceSize(evidence) <= GUIDANCE_LIMITS.evidenceBytes) return evidence;
  } catch {
    // Every failure is coverage information: fall through to the minimal package.
  }
  return unavailable(repository, "git-unavailable");
}

interface Raw {
  manifests: Map<string, ExtractedManifest>;
  apis: Array<{ path: string; value: string; served?: boolean }>;
  owners: Array<{ path: string }>;
  rules: Array<{ type: string; path: string; value: string }>;
}

async function collect(input: CollectGuidanceEvidenceInput, repository: string): Promise<GuidanceEvidence> {
  const deps = input.deps ?? {};
  const now = deps.now ?? Date.now;
  const files = deps.fs ?? NODE_REPOSITORY_FILES_FS;
  const { deadline } = input;
  const remainingMs = (): number | null => (deadline === undefined ? null : deadline - now());
  const abort = AbortSignal.any([input.signal, ...(deadline === undefined ? [] : [AbortSignal.timeout(Math.max(1, deadline - now()))])]);
  const stoppedReason = (): "timeout" | "stopped" => {
    const remaining = remainingMs();
    if (remaining !== null && remaining <= 0) return "timeout";
    return (input.signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ? "timeout" : "stopped";
  };
  const expired = (): boolean => abort.aborted || (remainingMs() ?? 1) <= 0;
  const knownRoots = [input.root];
  const counts = newFilteredCounts();
  const description = input.description === undefined ? undefined : scrubText(input.description, counts, knownRoots).trim();

  const inventory: Inventory = await listTrackedInventory({
    root: input.root,
    rules: input.policy.rules,
    signal: abort,
    ...(deps.run ? { run: deps.run } : {}),
    remainingMs,
    stoppedReason,
  });
  if (inventory.status === "unavailable") return unavailable(repository, inventory.reason ?? "git-unavailable", fitText(undefined, description));

  /* ---- ingestion: the one place a tracked path is accepted or refused ---- */
  const clean: string[] = [];
  for (const entry of inventory.entries) {
    if (!REGULAR_MODES.has(entry.mode)) { counts.paths++; continue; }
    const verdict = classifyPath(entry.path);
    if (verdict === "ok") clean.push(entry.path);
    else if (verdict === "absolute") counts.absolutePaths++;
    else if (verdict !== "excluded") counts.paths++;
  }
  const cleanSet = new Set(clean);
  const directories = new Set<string>();
  const manifestKinds = new Map<string, Set<ManifestKind>>();
  for (const file of clean) {
    for (let dir = dirOf(file); dir !== "." && !directories.has(dir); dir = dirOf(dir)) directories.add(dir);
    const kind = manifestKind(baseOf(file));
    if (kind !== null) {
      const dir = dirOf(file);
      manifestKinds.set(dir, (manifestKinds.get(dir) ?? new Set()).add(kind));
    }
  }

  /* ---- reads: protected, bounded, and never through a link ---- */
  let realRoot: string | null | undefined;
  const reader = gatedFs(files, abort);
  let inspected = 0;
  let readBytes = 0;
  let inspectLimited = false;
  let truncatedInputs = 0;
  let unreadableInputs = 0;
  let extractionLimited = false;
  let parseErrors = 0;
  let halted = false;
  const texts = new Map<string, string | null>();
  const readOnce = async (file: string, cap: number): Promise<string | null> => {
    if (texts.has(file)) return texts.get(file)!;
    if (halted || !cleanSet.has(file)) return null;
    if (expired()) { halted = true; return null; }
    const room = Math.min(cap, GUIDANCE_LIMITS.totalReadBytes - readBytes);
    if (inspected >= GUIDANCE_LIMITS.inspectedInputs || room < MIN_READ_BYTES) { inspectLimited = true; return null; }
    if (realRoot === undefined) {
      try { realRoot = await reader.realpath(input.root); } catch { realRoot = null; }
    }
    if (realRoot === null) { halted = true; return null; }
    inspected++;
    const read = await readWorktreeFile(realRoot, file, room, files, abort, { noLinks: true });
    if ("stopped" in read) { halted = true; return null; }
    if (!read.ok) { unreadableInputs++; texts.set(file, null); return null; }
    readBytes += Buffer.byteLength(read.text);
    if (read.truncated) truncatedInputs++;
    texts.set(file, read.text);
    return read.text;
  };

  const raw: Raw = { manifests: new Map(), apis: [], owners: [], rules: [] };
  const manifestPathsIn = (dir: string): string[] => clean
    .filter((file) => dirOf(file) === dir && (isReadableManifest(baseOf(file)) || isWorkspaceFile(baseOf(file))));
  const readManifest = async (file: string): Promise<ExtractedManifest | null> => {
    if (raw.manifests.has(file)) return raw.manifests.get(file)!;
    const text = await readOnce(file, GUIDANCE_LIMITS.inputBytes);
    if (text === null) return null;
    const extracted = extractManifest(baseOf(file), text);
    if (extracted.parseError) parseErrors++;
    if (extracted.truncated) extractionLimited = true;
    raw.manifests.set(file, extracted);
    return extracted;
  };

  // Tier 0: the AGENTS.md summary. A tracked, regular file only.
  let summary: string | undefined;
  if (cleanSet.has("AGENTS.md")) {
    const text = await readOnce("AGENTS.md", GUIDANCE_LIMITS.summaryBytes);
    if (text !== null) summary = scrubText(text, counts, knownRoots).trim();
  }

  // Tier 1: direct root manifests. Tier 2: workspace members, round by round, inside the tracked tree.
  const members = new Set<string>();
  let unresolvedWorkspaceGlobs = 0;
  let memberLimitReached = false;
  let pending: WorkspaceDeclaration[] = [];
  const declare = (file: string, extracted: ExtractedManifest | null): void => {
    if (extracted && extracted.workspaces.length > 0) pending.push({ base: dirOf(file), patterns: extracted.workspaces });
  };
  for (const file of manifestPathsIn(".")) declare(file, await readManifest(file));
  const manifestDirSet = new Set(manifestKinds.keys());
  for (let round = 0; round < MEMBER_ROUNDS && pending.length > 0 && !halted; round++) {
    const resolved = resolveWorkspaces(pending, directories, manifestDirSet, members);
    unresolvedWorkspaceGlobs += resolved.unresolved;
    memberLimitReached ||= resolved.limitReached;
    pending = [];
    for (const dir of resolved.members) members.add(dir);
    for (const dir of resolved.members) {
      for (const file of manifestPathsIn(dir)) declare(file, await readManifest(file));
    }
  }

  // Tier 3: API definitions, a couple per folder so one folder cannot use every read.
  const apiCandidates = clean.filter((file) => apiDefinitionName(baseOf(file)));
  apiCandidates.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const perFolder = new Map<string, number>();
  let apiReads = 0;
  for (const file of apiCandidates) {
    if (halted) break;
    if (apiReads >= API_READS) { extractionLimited = true; break; }
    const dir = dirOf(file);
    const seen = perFolder.get(dir) ?? 0;
    if (seen >= API_PER_FOLDER) { extractionLimited = true; continue; }
    perFolder.set(dir, seen + 1);
    apiReads++;
    const text = await readOnce(file, GUIDANCE_LIMITS.inputBytes);
    const found = text === null ? null : extractApiDefinition(file, text);
    if (found) raw.apis.push({ path: file, value: found.value, ...(found.served !== undefined ? { served: found.served } : {}) });
  }

  // Tier 4: ownership files. Only that an ownership file names owners leaves the checkout, so a
  // gap stays visible. Who owns what is organization-specific, and only a configured `owners` rule reports it.
  for (const file of OWNER_FILES) {
    if (halted || !cleanSet.has(file)) continue;
    const text = await readOnce(file, GUIDANCE_LIMITS.inputBytes);
    if (text !== null && hasOwnershipEntries(text)) raw.owners.push({ path: file });
  }

  // Tier 5: configured rules, the only organization-specific signals.
  for (const rule of [...input.policy.rules].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0))) {
    const matched = ruleFilePaths(rule, clean, RULE_FILES_PER_ENTRY * rule.files.length);
    // A rule's signal may live only in a file past the limit, so its absence proves nothing.
    if (matched.limited) extractionLimited = true;
    for (const file of matched.paths) {
      if (halted) break;
      const text = await readOnce(file, GUIDANCE_LIMITS.inputBytes);
      if (text === null) continue;
      const applied = applyRule(rule, text);
      if (applied.parseError) parseErrors++;
      if (applied.limited) extractionLimited = true;
      for (const value of applied.values) raw.rules.push({ type: rule.type, path: file, value });
    }
  }

  // A setup.py is a program, not data: it is never read or run, so what it declares is unknown.
  if (clean.some((file) => baseOf(file) === "setup.py")) extractionLimited = true;

  // Tier 6: every other manifest, shallow and first-party first.
  const others = clean
    .filter((file) => (isReadableManifest(baseOf(file)) || isWorkspaceFile(baseOf(file))) && !raw.manifests.has(file))
    .sort((a, b) => {
      const compact = Number(pathRole(dirOf(a)) !== null) - Number(pathRole(dirOf(b)) !== null);
      return compact || a.split("/").length - b.split("/").length || (a < b ? -1 : 1);
    });
  let compactReads = 0;
  for (const file of others) {
    if (halted) break;
    if (pathRole(dirOf(file)) !== null && ++compactReads > COMPACT_MANIFEST_READS) { inspectLimited = true; continue; }
    await readManifest(file);
  }

  /* ---- shape ---- */
  const hints = new Map<string, "application" | "library">();
  for (const [file, extracted] of raw.manifests) {
    if (extracted.role && !hints.has(dirOf(file))) hints.set(dirOf(file), extracted.role);
  }
  const plan: ComponentPlan = planComponents({ paths: clean, manifestKinds, members, hints });
  const roleAt = (dir: string) => pathRole(dir) ?? plan.components.get(plan.componentOf(dir))!.role;

  /* ---- signals ---- */
  const candidates: RankedSignal[] = [];
  const push = (signal: GuidanceSignal, baseRank: number): void => {
    const component = signal.component ?? ".";
    candidates.push({ signal, rank: baseRank, depth: component === "." ? 0 : component.split("/").length });
  };
  const make = (type: string, value: string, source: string, extra: { served?: boolean } = {}): GuidanceSignal => {
    const dir = dirOf(source);
    return { type, value, source, component: plan.componentOf(dir), role: roleAt(dir), ...extra };
  };

  for (const file of clean) {
    const kind = manifestKind(baseOf(file));
    if (kind !== null && baseOf(file) !== "go.work") push(make("manifest", kind, file), 0);
  }
  for (const [file, extracted] of [...raw.manifests].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const owner = plan.components.get(plan.componentOf(dirOf(file)))!;
    for (const name of new Set([...extracted.dependencies.map((item) => item.name), ...extracted.hints])) {
      const framework = frameworkFor(name);
      if (!framework) continue;
      owner.frameworks.add(framework);
      push(make("framework", framework, file), 0);
    }
    for (const dependency of extracted.dependencies) {
      const value = safeValue(dependency.name, counts, knownRoots);
      if (value !== null) push(make("dependency", value, file), dependency.dev ? 3 : 2);
    }
  }
  for (const component of plan.components.values()) {
    if (COMPACT_ROLES.has(component.role)) continue;
    const top = [...component.languages.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, LANGUAGE_SIGNALS_PER_COMPONENT);
    for (const [language] of top) {
      const source = component.own.find((file) => languageOf(baseOf(file)) === language);
      if (source) push({ type: "language", value: language, source, component: component.path, role: component.role }, 0);
    }
  }
  for (const api of raw.apis) push(make("api-definition", api.value, api.path, api.served !== undefined ? { served: api.served } : {}), 4);
  for (const owner of raw.owners) push(make("owner", "ownership-file", owner.path), 5);
  for (const rule of raw.rules) {
    const value = safeValue(rule.value, counts, knownRoots);
    if (value !== null) push(make(rule.type, value, rule.path), 1);
  }
  const ranked = finalizeRanks(candidates);

  /* ---- structure ---- */
  const ordered = orderedComponents(plan);
  const samples = selectSamples(ordered, GUIDANCE_LIMITS.evidenceBudget.structure);
  const root = summarizeRoot(clean);
  const allSamples = [...samples.firstParty, ...samples.compact].slice(0, 256);
  const cap = <T>(list: T[], max: number): T[] => list.slice(0, max);
  const structure = fitStructure({
    rootNames: cap(root.rootNames, 128),
    directoryCounts: cap(root.directoryCounts, 128),
    samples: allSamples,
    components: cap(ordered.map(componentView), 128),
    alreadyOmitted: {
      samples: samples.unselected + (samples.firstParty.length + samples.compact.length - allSamples.length),
      components: Math.max(0, ordered.length - 128),
      rootNames: Math.max(0, root.rootNames.length - 128),
      directories: Math.max(0, root.directoryCounts.length - 128),
    },
  });

  /* ---- assemble and fit ---- */
  const text = fitText(summary, description);
  const fitted = fitSignals(ranked);
  const stopped = halted || expired();
  const status = inventory.status === "partial" || stopped ? "partial" : "complete";
  const reason = inventory.reason ?? (stopped ? stoppedReason() : undefined);
  const build = (signals: GuidanceSignal[], section: GuidanceEvidence["structure"], fit: { summary?: string; description?: string }): GuidanceEvidence => ({
    schema: 1,
    repository,
    scope: { source: "tracked-files", inventory: status, ...(status === "partial" && reason ? { reason } : {}) },
    coverage: {
      paths: inventory.entries.length,
      pathsListed: clean.length,
      inspected,
      inspectLimited,
      parseErrors,
      truncatedInputs,
      untrackedExcluded: true,
      unresolvedWorkspaceGlobs,
      memberLimitReached,
      signalsOmitted: Math.max(0, ranked.length - signals.length),
      unreadableInputs,
      extractionLimited,
    },
    ...(fit.summary !== undefined ? { summary: fit.summary } : {}),
    ...(fit.description !== undefined ? { description: fit.description } : {}),
    structure: section,
    signals,
    filtered: { ...counts },
  });
  let evidence = build(fitted.kept, structure, text);
  // Belt and braces: the category budgets sum to the limit, so this runs only if the envelope itself ran long.
  const signals = [...fitted.kept];
  let section = structure;
  while (evidenceSize(evidence) > GUIDANCE_LIMITS.evidenceBytes) {
    if (signals.length > 0) signals.pop();
    else if (section.samples.length > 0) section = { ...section, samples: section.samples.slice(0, -1) };
    else if (section.components.length > 1) section = { ...section, components: section.components.slice(0, -1) };
    else if (section.rootNames.length > 0) section = { ...section, rootNames: section.rootNames.slice(0, -1) };
    else if (section.directoryCounts.length > 0) section = { ...section, directoryCounts: section.directoryCounts.slice(0, -1) };
    else break;
    evidence = build(signals, section, text);
  }
  return evidence;
}

