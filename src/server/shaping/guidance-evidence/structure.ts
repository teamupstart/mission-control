import { GUIDANCE_LIMITS, type GuidanceComponent, type GuidanceComponentRole } from "@shared/guidance-matching.ts";
import { languageOf, manifestKind, type ManifestKind } from "./extractors.ts";

/**
 * The repository's shape, from tracked paths alone: components (a folder with a manifest, a
 * declared workspace member, or a folder named for tests, end-to-end checks or examples), their
 * roles, per-folder counts and representative paths. A fixture is told apart from the product by
 * where it lives: whatever sits under a test, end-to-end or example folder is attributed to that
 * role and never to the repository.
 */

const E2E_SEGMENTS = new Set(["e2e", "end-to-end", "e2e-tests", "cypress", "playwright"]);
const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "testing", "testdata", "fixtures", "fixture", "__fixtures__"]);
const EXAMPLE_SEGMENTS = new Set(["example", "examples", "sample", "samples", "demo", "demos", "playground"]);
const INFRA_SEGMENTS = new Set([
  "infra", "infrastructure", "terraform", "deploy", "deployment", "deployments", "k8s", "kubernetes", "helm", "charts",
  "ansible", "cdk", "pulumi", "devops", "iac", "cloudformation",
]);
const LIBRARY_SEGMENTS = new Set(["packages", "libs", "lib", "crates", "pkg", "modules", "shared", "common"]);
const APPLICATION_SEGMENTS = new Set(["apps", "app", "services", "service", "cmd", "server", "servers", "web", "api", "cli", "bin"]);
const INFRA_KINDS = new Set<ManifestKind>(["terraform", "docker", "helm"]);

export type PathRole = "e2e" | "test" | "example";

/** The role a path's own folder names give it, from the shallowest such name; null when none. */
export function pathRole(dir: string): PathRole | null {
  for (const segment of dir.split("/")) {
    const lower = segment.toLowerCase();
    if (E2E_SEGMENTS.has(lower)) return "e2e";
    if (TEST_SEGMENTS.has(lower)) return "test";
    if (EXAMPLE_SEGMENTS.has(lower)) return "example";
  }
  return null;
}

/** The prefix of `dir` through its first test, e2e or example folder, when that is at most two deep. */
export function roleContainer(dir: string): string | null {
  const segments = dir === "." ? [] : dir.split("/");
  for (const [index, segment] of segments.entries()) {
    const lower = segment.toLowerCase();
    if (E2E_SEGMENTS.has(lower) || TEST_SEGMENTS.has(lower) || EXAMPLE_SEGMENTS.has(lower)) {
      return index <= 1 ? segments.slice(0, index + 1).join("/") : null;
    }
  }
  return null;
}

/** The component role of a folder: path names first, then what its manifests are, then conventions. */
export function roleOf(dir: string, kinds: ReadonlySet<ManifestKind>, hint?: "application" | "library"): GuidanceComponentRole {
  const named = pathRole(dir);
  if (named) return named;
  const segments = (dir === "." ? [] : dir.split("/")).map((part) => part.toLowerCase());
  if (segments.some((part) => INFRA_SEGMENTS.has(part))) return "infrastructure";
  if (kinds.size > 0 && [...kinds].every((kind) => INFRA_KINDS.has(kind))) return "infrastructure";
  if (hint) return hint;
  if (segments.some((part) => LIBRARY_SEGMENTS.has(part))) return "library";
  if (segments.some((part) => APPLICATION_SEGMENTS.has(part))) return "application";
  return dir === "." ? "application" : "unknown";
}

export function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "." : path.slice(0, slash);
}

export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function parentOf(dir: string): string {
  return dirOf(dir);
}

const LOCKFILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "go.sum", "poetry.lock", "pipfile.lock", "gemfile.lock",
  "composer.lock", "mix.lock", "package.resolved", "bun.lockb", "uv.lock", "packages.lock.json", "gradle.lockfile", ".terraform.lock.hcl",
]);
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "svg", "bmp", "pdf", "zip", "gz", "tgz", "tar", "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "mov", "wav", "bin", "dll", "so", "dylib", "exe", "class", "jar", "map",
]);

export function isLockfile(base: string): boolean {
  return LOCKFILES.has(base.toLowerCase());
}

function noisy(base: string): boolean {
  const lower = base.toLowerCase();
  if (isLockfile(lower) || lower.startsWith(".") || /^(?:license|licence|notice|changelog)/.test(lower) || lower.endsWith(".min.js")) return true;
  const dot = lower.lastIndexOf(".");
  return dot > 0 && BINARY_EXTENSIONS.has(lower.slice(dot + 1));
}

export interface ComponentAccumulator {
  path: string;
  role: GuidanceComponentRole;
  kinds: Set<ManifestKind>;
  frameworks: Set<string>;
  languages: Map<string, number>;
  files: number;
  /** Own files, for samples, in path order. */
  own: string[];
}

export interface ComponentPlan {
  components: Map<string, ComponentAccumulator>;
  /** The component folder a folder belongs to: its nearest component, `.` at worst. */
  componentOf(dir: string): string;
}

export interface PlanInput {
  /** Clean, tracked, regular-file paths in code-unit order. */
  paths: readonly string[];
  /** Folders holding a manifest, and its kinds. */
  manifestKinds: ReadonlyMap<string, ReadonlySet<ManifestKind>>;
  members: ReadonlySet<string>;
  hints: ReadonlyMap<string, "application" | "library">;
}

/** Group tracked paths into components and count what each owns. */
export function planComponents(input: PlanInput): ComponentPlan {
  const set = new Set<string>(["."]);
  for (const dir of [...input.manifestKinds.keys(), ...input.members]) if (dir !== "." && pathRole(dir) === null) set.add(dir);
  for (const path of input.paths) {
    const container = roleContainer(dirOf(path));
    if (container !== null) set.add(container);
  }
  const componentOf = (dir: string): string => {
    for (let current = dir; current !== "."; current = parentOf(current)) if (set.has(current)) return current;
    return ".";
  };
  const components = new Map<string, ComponentAccumulator>();
  for (const dir of [...set].sort()) {
    const kinds = new Set<ManifestKind>(input.manifestKinds.get(dir) ?? []);
    const hint = input.hints.get(dir);
    components.set(dir, { path: dir, role: roleOf(dir, kinds, hint), kinds, frameworks: new Set(), languages: new Map(), files: 0, own: [] });
  }
  for (const path of input.paths) {
    const owner = components.get(componentOf(dirOf(path)))!;
    owner.files++;
    owner.own.push(path);
    const base = baseOf(path);
    const kind = manifestKind(base);
    if (kind !== null) owner.kinds.add(kind);
    const language = isLockfile(base) ? null : languageOf(base);
    // A file under a test, e2e or example folder nested deeper than a role container still belongs to the
    // component's files, but never to the product's languages.
    const nestedFixture = pathRole(dirOf(path)) !== null && pathRole(owner.path) === null;
    if (language && !nestedFixture) owner.languages.set(language, (owner.languages.get(language) ?? 0) + 1);
  }
  // A role that depended on kinds is decided again now that every manifest kind is known.
  for (const component of components.values()) {
    component.role = roleOf(component.path, component.kinds, input.hints.get(component.path));
  }
  return { components, componentOf };
}

function topLanguages(languages: ReadonlyMap<string, number>, limit: number): string[] {
  return [...languages.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([language]) => language);
}

export function componentView(component: ComponentAccumulator): GuidanceComponent {
  const indicators = [
    ...topLanguages(component.languages, 3),
    ...[...component.frameworks].sort(),
    ...[...component.kinds].sort(),
  ];
  return {
    path: component.path,
    role: component.role,
    indicators: [...new Set(indicators)].map((value) => value.slice(0, 64)).slice(0, 12),
    files: component.files,
  };
}

const ROLE_ORDER: Record<GuidanceComponentRole, number> = {
  application: 0, library: 0, infrastructure: 0, unknown: 0, example: 1, test: 1, e2e: 1,
};

function depthOf(dir: string): number {
  return dir === "." ? 0 : dir.split("/").length;
}

/** Components in priority order: the root, then test, e2e and example counts, then the rest by depth and path. */
export function orderedComponents(plan: ComponentPlan): ComponentAccumulator[] {
  const all = [...plan.components.values()];
  const root = all.filter((component) => component.path === ".");
  const compact = all.filter((component) => component.path !== "." && ROLE_ORDER[component.role] === 1);
  const rest = all.filter((component) => component.path !== "." && ROLE_ORDER[component.role] === 0);
  const byPath = (a: ComponentAccumulator, b: ComponentAccumulator): number => depthOf(a.path) - depthOf(b.path) || (a.path < b.path ? -1 : 1);
  return [...root, ...compact.sort(byPath), ...rest.sort(byPath)];
}

function sampleCandidates(component: ComponentAccumulator): string[] {
  const usable = component.own.filter((path) => {
    const base = baseOf(path);
    return path.split("/").length <= GUIDANCE_LIMITS.sampleDepth && !noisy(base) && manifestKind(base) === null;
  });
  const rank = (path: string): number => (languageOf(baseOf(path)) ? 0 : 1);
  return usable.sort((a, b) => rank(a) - rank(b) || a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
}

function interleave(groups: readonly string[][], limit: number): string[] {
  const out: string[] = [];
  for (let round = 0; out.length < limit; round++) {
    let any = false;
    for (const group of groups) {
      const path = group[round];
      if (path === undefined) continue;
      any = true;
      if (out.length < limit) out.push(path);
    }
    if (!any) break;
  }
  return out;
}

export interface SampleSelection {
  /** First-party samples, one per component before any second, in priority order. */
  firstParty: string[];
  /** Test, e2e and example samples, held to their share of the structure budget. */
  compact: string[];
  /** Candidates beyond what was selected. */
  unselected: number;
}

const FIRST_PARTY_SAMPLE_LIMIT = 160;

export function selectSamples(ordered: readonly ComponentAccumulator[], structureBudget: number): SampleSelection {
  const first = ordered.filter((component) => ROLE_ORDER[component.role] === 0).map(sampleCandidates);
  const compact = ordered.filter((component) => ROLE_ORDER[component.role] === 1).map(sampleCandidates);
  const firstParty = interleave(first, FIRST_PARTY_SAMPLE_LIMIT);
  const allowance = Math.floor(structureBudget / GUIDANCE_LIMITS.testSampleShareDenominator);
  let used = 0;
  const kept: string[] = [];
  for (const path of interleave(compact, 64)) {
    const cost = Buffer.byteLength(JSON.stringify(path)) + 1;
    if (used + cost > allowance) break;
    used += cost;
    kept.push(path);
  }
  const total = first.reduce((sum, group) => sum + group.length, 0) + compact.reduce((sum, group) => sum + group.length, 0);
  return { firstParty, compact: kept, unselected: total - firstParty.length - kept.length };
}

export interface RootSummary {
  rootNames: string[];
  directoryCounts: Array<{ path: string; files: number }>;
}

/** Names of the root's entries and tracked-file counts for its folders. */
export function summarizeRoot(paths: readonly string[]): RootSummary {
  const names = new Set<string>();
  const counts = new Map<string, number>();
  for (const path of paths) {
    const slash = path.indexOf("/");
    if (slash === -1) { names.add(path); continue; }
    const folder = path.slice(0, slash);
    names.add(`${folder}/`);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return {
    rootNames: [...names].sort(),
    directoryCounts: [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([path, files]) => ({ path, files })),
  };
}
