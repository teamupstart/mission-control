import { parse as parseToml } from "smol-toml";

/**
 * Light, non-executing readers for the manifests the built-in signal types come from. Each takes
 * the text of one tracked file (at most 64 KiB) and returns identifiers only: package names, never
 * versions, URLs or paths. Plain line parsing or `JSON.parse` or a TOML parse; nothing is
 * evaluated, imported or spawned, and a failure is a flag, never an exception.
 */

export type ManifestKind =
  | "npm" | "go" | "python" | "cargo" | "maven" | "gradle" | "bundler" | "composer" | "swift" | "mix" | "dotnet"
  | "docker" | "terraform" | "helm";

export interface ExtractedManifest {
  dependencies: Array<{ name: string; dev: boolean }>;
  /** Plugin or base-image identifiers that can name a framework but are not dependencies. */
  hints: string[];
  /** Declared workspace patterns, relative to the manifest's folder. */
  workspaces: string[];
  /** The package looks like a published library or an application, when the manifest says. */
  role?: "application" | "library";
  parseError: boolean;
  /** The manifest named more dependencies than one manifest may report, so some were left out. */
  truncated?: boolean;
}

/** What a manifest's file name says about it, with no read. */
export function manifestKind(base: string): ManifestKind | null {
  switch (base) {
    case "package.json": return "npm";
    case "go.mod": case "go.work": return "go";
    case "pyproject.toml": case "Pipfile": case "setup.cfg": case "setup.py": return "python";
    case "Cargo.toml": return "cargo";
    case "pom.xml": return "maven";
    case "build.gradle": case "build.gradle.kts": case "settings.gradle": case "settings.gradle.kts": return "gradle";
    case "Gemfile": return "bundler";
    case "composer.json": return "composer";
    case "Package.swift": return "swift";
    case "mix.exs": return "mix";
    case "Dockerfile": return "docker";
    case "Chart.yaml": return "helm";
    default: break;
  }
  if (/^requirements[\w.-]*\.txt$/.test(base)) return "python";
  if (base.endsWith(".csproj")) return "dotnet";
  if (base.endsWith(".tf")) return "terraform";
  if (base.startsWith("Dockerfile.") || base.endsWith(".Dockerfile")) return "docker";
  return null;
}

/** Manifests whose text is read: the rest (`*.tf`, `Chart.yaml`) are manifest kinds by name alone. */
export function isReadableManifest(base: string): boolean {
  const kind = manifestKind(base);
  return kind !== null && kind !== "terraform" && kind !== "helm" && base !== "setup.py";
}

/** Files that only declare workspace members. */
export function isWorkspaceFile(base: string): boolean {
  return base === "pnpm-workspace.yaml" || base === "lerna.json";
}

/** The lines of `text`, each held to a length a line pattern can scan in linear time. */
export function linesOf(text: string): string[] {
  return text.split("\n").map((line) => (line.length > 2000 ? line.slice(0, 2000) : line));
}

const MAX_DEPENDENCIES = 64;
const NAME = /^[A-Za-z0-9_@][A-Za-z0-9._@/:+-]{0,126}$/;

function emptyManifest(): ExtractedManifest {
  return { dependencies: [], hints: [], workspaces: [], parseError: false };
}

function validName(name: string): string | null {
  const trimmed = name.trim();
  if (!NAME.test(trimmed) || trimmed.includes("://") || trimmed.startsWith("git+") || trimmed.startsWith("@types/")) return null;
  return trimmed;
}

function addDependency(out: ExtractedManifest, name: string | null, dev: boolean): void {
  if (name === null) return;
  if (out.dependencies.length >= MAX_DEPENDENCIES) { out.truncated = true; return; }
  out.dependencies.push({ name, dev });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownKeys(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

/**
 * The string items of a list, at most `limit` of them. A list longer than that is cut, and the cut
 * is recorded on `out` (`truncated`) so the package never reports evidence as complete when some
 * of it was left out before it reached `addDependency`.
 */
function strings(out: ExtractedManifest, value: unknown, limit = 64): string[] {
  if (!Array.isArray(value)) return [];
  const all = value.filter((item): item is string => typeof item === "string");
  if (all.length > limit) out.truncated = true;
  return all.slice(0, limit);
}

/** Workspace patterns, at most 64, with a longer list recorded as truncated. */
function capWorkspaces(out: ExtractedManifest): void {
  if (out.workspaces.length > 64) out.truncated = true;
  out.workspaces = out.workspaces.slice(0, 64);
}

/** A package name from a requirement line such as `Name[extra]>=1.0 ; marker`. */
function pythonName(requirement: string): string | null {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]{0,100})/.exec(requirement);
  return match ? validName(match[1]!.toLowerCase().replaceAll("_", "-")) : null;
}

function packageJson(text: string): ExtractedManifest {
  const out = emptyManifest();
  let value: unknown;
  try { value = JSON.parse(text); } catch { out.parseError = true; return out; }
  if (!isRecord(value)) { out.parseError = true; return out; }
  for (const name of ownKeys(value.dependencies)) addDependency(out, validName(name), false);
  for (const name of ownKeys(value.optionalDependencies)) addDependency(out, validName(name), false);
  for (const name of ownKeys(value.devDependencies)) addDependency(out, validName(name), true);
  const workspaces = value.workspaces;
  out.workspaces = Array.isArray(workspaces) ? strings(out, workspaces) : isRecord(workspaces) ? strings(out, workspaces.packages) : [];
  if (value.bin !== undefined || (isRecord(value.scripts) && typeof value.scripts.start === "string")) out.role = "application";
  else if (value.private !== true && (value.main !== undefined || value.exports !== undefined || value.module !== undefined || value.types !== undefined)) out.role = "library";
  return out;
}

function goPath(module: string): string | null {
  const parts = module.split("/");
  // The host is dropped and the major-version suffix too: the identifier is the project, not where it is hosted.
  if (parts.length > 1 && parts[0]!.includes(".")) parts.shift();
  if (parts.length > 1 && /^v\d+$/.test(parts[parts.length - 1]!)) parts.pop();
  return validName(parts.join("/"));
}

function goMod(text: string): ExtractedManifest {
  const out = emptyManifest();
  let inBlock = false;
  for (const raw of linesOf(text)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (line === "") continue;
    if (inBlock) {
      if (line === ")") { inBlock = false; continue; }
      addDependency(out, goPath(line.split(/\s+/)[0]!), false);
      continue;
    }
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    const single = /^require\s+(\S+)/.exec(line);
    if (single) addDependency(out, goPath(single[1]!), false);
  }
  return out;
}

function goWork(text: string): ExtractedManifest {
  const out = emptyManifest();
  let inBlock = false;
  for (const raw of linesOf(text)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (line === "") continue;
    if (inBlock) {
      if (line === ")") { inBlock = false; continue; }
      out.workspaces.push(line.replace(/^["']|["']$/g, ""));
      continue;
    }
    if (/^use\s*\($/.test(line)) { inBlock = true; continue; }
    const single = /^use\s+(\S+)/.exec(line);
    if (single) out.workspaces.push(single[1]!.replace(/^["']|["']$/g, ""));
  }
  capWorkspaces(out);
  return out;
}

function requirementsTxt(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const raw of linesOf(text)) {
    const line = raw.replace(/\s#.*$/, "").trim();
    if (line === "" || line.startsWith("#") || line.startsWith("-") || line.includes("://") || line.startsWith("git+")) continue;
    addDependency(out, pythonName(line), false);
  }
  return out;
}

function tomlTable(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function pyproject(text: string): ExtractedManifest {
  const out = emptyManifest();
  let doc: Record<string, unknown>;
  try { doc = parseToml(text) as Record<string, unknown>; } catch { out.parseError = true; return out; }
  const project = tomlTable(doc.project);
  for (const requirement of strings(out, project.dependencies)) addDependency(out, pythonName(requirement), false);
  for (const group of Object.values(tomlTable(project["optional-dependencies"]))) {
    for (const requirement of strings(out, group)) addDependency(out, pythonName(requirement), true);
  }
  for (const group of Object.values(tomlTable(doc["dependency-groups"]))) {
    for (const requirement of strings(out, group)) addDependency(out, pythonName(requirement), true);
  }
  const tool = tomlTable(doc.tool);
  const poetry = tomlTable(tool.poetry);
  for (const name of ownKeys(poetry.dependencies)) if (name !== "python") addDependency(out, pythonName(name), false);
  for (const group of Object.values(tomlTable(poetry.group))) {
    for (const name of ownKeys(tomlTable(group).dependencies)) addDependency(out, pythonName(name), true);
  }
  out.workspaces = strings(out, tomlTable(tomlTable(tool.uv).workspace).members);
  return out;
}

function pipfile(text: string): ExtractedManifest {
  const out = emptyManifest();
  let doc: Record<string, unknown>;
  try { doc = parseToml(text) as Record<string, unknown>; } catch { out.parseError = true; return out; }
  for (const name of ownKeys(doc.packages)) addDependency(out, pythonName(name), false);
  for (const name of ownKeys(doc["dev-packages"])) addDependency(out, pythonName(name), true);
  return out;
}

function setupCfg(text: string): ExtractedManifest {
  const out = emptyManifest();
  let inList = false;
  for (const raw of linesOf(text)) {
    if (/^\s*install_requires\s*=/.test(raw)) {
      inList = true;
      const rest = raw.slice(raw.indexOf("=") + 1).trim();
      if (rest) addDependency(out, pythonName(rest), false);
      continue;
    }
    if (inList) {
      if (/^\s+\S/.test(raw)) { if (!raw.trim().startsWith("#")) addDependency(out, pythonName(raw), false); }
      else inList = false;
    }
  }
  return out;
}

function cargo(text: string): ExtractedManifest {
  const out = emptyManifest();
  let doc: Record<string, unknown>;
  try { doc = parseToml(text) as Record<string, unknown>; } catch { out.parseError = true; return out; }
  const workspace = tomlTable(doc.workspace);
  for (const name of ownKeys(doc.dependencies)) addDependency(out, validName(name), false);
  for (const name of ownKeys(workspace.dependencies)) addDependency(out, validName(name), false);
  for (const name of ownKeys(doc["build-dependencies"])) addDependency(out, validName(name), false);
  for (const name of ownKeys(doc["dev-dependencies"])) addDependency(out, validName(name), true);
  // Platform-specific tables: `[target.<spec>.dependencies]` and its build and dev forms.
  for (const spec of Object.values(tomlTable(doc.target))) {
    const table = tomlTable(spec);
    for (const name of ownKeys(table.dependencies)) addDependency(out, validName(name), false);
    for (const name of ownKeys(table["build-dependencies"])) addDependency(out, validName(name), false);
    for (const name of ownKeys(table["dev-dependencies"])) addDependency(out, validName(name), true);
  }
  out.workspaces = strings(out, workspace.members);
  if (isRecord(doc.lib)) out.role = "library";
  else if (doc.bin !== undefined) out.role = "application";
  return out;
}

function pom(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const block of text.matchAll(/<dependency>([\s\S]{0,2000}?)<\/dependency>/g)) {
    const artifact = /<artifactId>\s*([^<\s]{1,100})\s*<\/artifactId>/.exec(block[1]!);
    const scope = /<scope>\s*([a-z]+)\s*<\/scope>/.exec(block[1]!);
    if (artifact) addDependency(out, validName(artifact[1]!), scope?.[1] === "test");
  }
  for (const module of text.matchAll(/<module>\s*([^<]{1,200}?)\s*<\/module>/g)) out.workspaces.push(module[1]!);
  capWorkspaces(out);
  return out;
}

function gradle(text: string): ExtractedManifest {
  const out = emptyManifest();
  const configuration = /\b(implementation|api|compile|compileOnly|runtimeOnly|runtime|testImplementation|testCompile|testRuntimeOnly|annotationProcessor|kapt|classpath|developmentOnly)\b\s*\(?\s*["']([^"':\s]{1,100}):([^"':\s]{1,100})(?::[^"'\s]*)?["']/g;
  for (const match of text.matchAll(configuration)) addDependency(out, validName(`${match[2]}:${match[3]}`), match[1]!.startsWith("test"));
  for (const plugin of text.matchAll(/\bid\s*\(?\s*["']([A-Za-z0-9._-]{1,100})["']/g)) out.hints.push(plugin[1]!);
  for (const line of text.matchAll(/\binclude\b\s*\(?([^\n)]{1,500})/g)) {
    for (const name of line[1]!.matchAll(/["']([^"']{1,100})["']/g)) out.workspaces.push(name[1]!.replace(/^:/, "").replaceAll(":", "/"));
  }
  capWorkspaces(out);
  out.hints = out.hints.slice(0, 16);
  return out;
}

function gemfile(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const match of text.matchAll(/^\s*gem\s+["']([A-Za-z0-9._-]{1,100})["']/gm)) addDependency(out, validName(match[1]!), false);
  return out;
}

function composer(text: string): ExtractedManifest {
  const out = emptyManifest();
  let value: unknown;
  try { value = JSON.parse(text); } catch { out.parseError = true; return out; }
  if (!isRecord(value)) { out.parseError = true; return out; }
  for (const name of ownKeys(value.require)) if (name !== "php" && !name.startsWith("ext-")) addDependency(out, validName(name), false);
  for (const name of ownKeys(value["require-dev"])) if (name !== "php" && !name.startsWith("ext-")) addDependency(out, validName(name), true);
  return out;
}

function swiftPackage(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const match of text.matchAll(/\burl:\s*"([^"\n]{1,300})"/g)) {
    // The last path segment only: the URL, its host and its owner never survive.
    const segment = match[1]!.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
    addDependency(out, validName(segment), false);
  }
  return out;
}

function mix(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const match of text.matchAll(/\{\s*:([a-z][a-z0-9_]{0,60})\s*,/g)) addDependency(out, validName(match[1]!), false);
  return out;
}

function csproj(text: string): ExtractedManifest {
  const out = emptyManifest();
  for (const match of text.matchAll(/<PackageReference\s+[^>]{0,300}?Include\s*=\s*"([^"]{1,100})"/g)) addDependency(out, validName(match[1]!), false);
  return out;
}

/** The base-image names of a Dockerfile: no registry host, owner, tag or digest. */
function dockerfile(text: string): ExtractedManifest {
  const out = emptyManifest();
  const stages = new Set<string>();
  for (const raw of linesOf(text)) {
    const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(raw);
    if (!match) continue;
    const image = match[1]!;
    // A stage alias names later instructions only: `FROM node AS node` pulls the external image `node`.
    const earlierStage = stages.has(image.toLowerCase());
    if (match[2]) stages.add(match[2].toLowerCase());
    if (image.toLowerCase() === "scratch" || image.includes("$") || earlierStage) continue;
    const name = image.replace(/@.*$/, "").split("/").pop()!.replace(/:.*$/, "");
    addDependency(out, validName(name.toLowerCase()), false);
  }
  return out;
}

/** The identifiers of one manifest's text. Never throws. */
export function extractManifest(base: string, text: string): ExtractedManifest {
  try {
    switch (base) {
      case "package.json": return packageJson(text);
      case "go.mod": return goMod(text);
      case "go.work": return goWork(text);
      case "pyproject.toml": return pyproject(text);
      case "Pipfile": return pipfile(text);
      case "setup.cfg": return setupCfg(text);
      case "Cargo.toml": return cargo(text);
      case "pom.xml": return pom(text);
      case "build.gradle": case "build.gradle.kts": case "settings.gradle": case "settings.gradle.kts": return gradle(text);
      case "Gemfile": return gemfile(text);
      case "composer.json": return composer(text);
      case "Package.swift": return swiftPackage(text);
      case "mix.exs": return mix(text);
      case "pnpm-workspace.yaml": return pnpmWorkspace(text);
      case "lerna.json": return lerna(text);
      default: break;
    }
    if (/^requirements[\w.-]*\.txt$/.test(base)) return requirementsTxt(text);
    if (base.endsWith(".csproj")) return csproj(text);
    if (base === "Dockerfile" || base.startsWith("Dockerfile.") || base.endsWith(".Dockerfile")) return dockerfile(text);
  } catch {
    return { ...emptyManifest(), parseError: true };
  }
  return emptyManifest();
}

/** `packages:` followed by `- pattern` lines, the only part of the file that matters. */
function pnpmWorkspace(text: string): ExtractedManifest {
  const out = emptyManifest();
  let inPackages = false;
  for (const raw of linesOf(text)) {
    if (/^packages\s*:/.test(raw)) { inPackages = true; continue; }
    if (!inPackages) continue;
    const item = /^\s+-\s+["']?([^"'#\n]{1,200}?)["']?\s*(?:#.*)?$/.exec(raw);
    if (item) out.workspaces.push(item[1]!);
    else if (/^\S/.test(raw)) inPackages = false;
  }
  capWorkspaces(out);
  return out;
}

function lerna(text: string): ExtractedManifest {
  const out = emptyManifest();
  try {
    const value: unknown = JSON.parse(text);
    if (isRecord(value)) out.workspaces = strings(out, value.packages);
  } catch { out.parseError = true; }
  return out;
}

/* --------------------------------------------------------------------- frameworks */

const FRAMEWORK_EXACT = new Map<string, string>([
  ["react", "react"], ["react-dom", "react"], ["next", "next"], ["vue", "vue"], ["nuxt", "nuxt"], ["@angular/core", "angular"],
  ["svelte", "svelte"], ["@sveltejs/kit", "sveltekit"], ["express", "express"], ["fastify", "fastify"], ["hono", "hono"],
  ["koa", "koa"], ["@nestjs/core", "nestjs"], ["electron", "electron"], ["vite", "vite"], ["@grpc/grpc-js", "grpc"],
  ["django", "django"], ["flask", "flask"], ["fastapi", "fastapi"], ["tornado", "tornado"], ["starlette", "starlette"],
  ["grpcio", "grpc"], ["rails", "rails"], ["sinatra", "sinatra"], ["gin-gonic/gin", "gin"], ["labstack/echo", "echo"],
  ["gofiber/fiber", "fiber"], ["go-chi/chi", "chi"], ["grpc", "grpc"], ["actix-web", "actix-web"], ["axum", "axum"],
  ["rocket", "rocket"], ["tonic", "grpc"], ["laravel/framework", "laravel"], ["phoenix", "phoenix"], ["vapor", "vapor"],
  ["aws-cdk-lib", "cdk"], ["pulumi", "pulumi"],
]);
const FRAMEWORK_PREFIX: ReadonlyArray<readonly [string, string]> = [
  ["spring-boot", "spring-boot"], ["org.springframework.boot", "spring-boot"], ["io.quarkus", "quarkus"], ["quarkus", "quarkus"],
  ["io.micronaut", "micronaut"], ["io.grpc", "grpc"], ["grpc-", "grpc"], ["symfony/", "symfony"], ["microsoft.aspnetcore", "aspnet"],
];

/** The framework a dependency or plugin identifier names, if it is a well-known one. */
export function frameworkFor(identifier: string): string | null {
  const lower = identifier.toLowerCase();
  const exact = FRAMEWORK_EXACT.get(lower);
  if (exact) return exact;
  for (const [prefix, name] of FRAMEWORK_PREFIX) if (lower.startsWith(prefix)) return name;
  return null;
}

/* ------------------------------------------------------------------- languages */

const LANGUAGES = new Map<string, string>([
  ["ts", "typescript"], ["tsx", "typescript"], ["mts", "typescript"], ["cts", "typescript"], ["js", "javascript"], ["jsx", "javascript"],
  ["mjs", "javascript"], ["cjs", "javascript"], ["py", "python"], ["go", "go"], ["rs", "rust"], ["java", "java"], ["kt", "kotlin"],
  ["kts", "kotlin"], ["swift", "swift"], ["rb", "ruby"], ["php", "php"], ["cs", "csharp"], ["ex", "elixir"], ["exs", "elixir"],
  ["scala", "scala"], ["c", "c"], ["h", "c"], ["cc", "cpp"], ["cpp", "cpp"], ["hpp", "cpp"], ["sh", "shell"], ["dart", "dart"],
  ["lua", "lua"],
]);

/** The language of a source file by extension, or null. */
export function languageOf(base: string): string | null {
  const dot = base.lastIndexOf(".");
  return dot > 0 ? LANGUAGES.get(base.slice(dot + 1).toLowerCase()) ?? null : null;
}

/* -------------------------------------------------------------- definitions, owners */

export interface ApiDefinition {
  value: "openapi" | "grpc" | "protobuf" | "graphql" | "asyncapi";
  /**
   * `false` only when the file sits in a folder named for clients or generated code. Never `true`:
   * a definition alone cannot show that this repository serves the interface, since it may be a
   * shared contract or a consumed copy. Absent means unknown.
   */
  served?: boolean;
}

const CLIENT_SEGMENTS = new Set(["client", "clients", "sdk", "sdks", "stubs", "consumer", "consumers", "generated", "gen"]);

/** `served: false` for a recognized client copy, and nothing otherwise: served is never inferred. */
function clientOnly(clientCopy: boolean): { served?: false } {
  return clientCopy ? { served: false } : {};
}

/** Whether the file name is one an API definition can have, with no read. */
export function apiDefinitionName(base: string): boolean {
  const lower = base.toLowerCase();
  return /^(?:openapi|swagger|asyncapi)[\w.-]*\.(?:ya?ml|json)$/.test(lower) || /\.(?:proto|graphqls?)$/.test(lower);
}

/**
 * What an API definition file is, from its name and its text. A definition inside a folder named
 * for clients or generated code is a client's copy (`served: false`). Any other definition leaves
 * `served` unknown: affirmative evidence of a server is a framework or dependency signal, which
 * the scorer reads beside it, not something this file can establish.
 */
export function extractApiDefinition(path: string, text: string): ApiDefinition | null {
  const lower = path.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  const clientCopy = lower.split("/").slice(0, -1).some((part) => CLIENT_SEGMENTS.has(part));
  if (/^(?:openapi|swagger)/.test(base)) {
    return /(?:^|\n)\s*["']?paths["']?\s*:/.test(text) ? { value: "openapi", ...clientOnly(clientCopy) } : { value: "openapi" };
  }
  if (base.startsWith("asyncapi")) return { value: "asyncapi" };
  if (base.endsWith(".proto")) {
    return /(?:^|\n)\s*service\s+[A-Za-z_]\w*\s*\{/.test(text) ? { value: "grpc", ...clientOnly(clientCopy) } : { value: "protobuf" };
  }
  if (/\.graphqls?$/.test(base)) {
    return /(?:^|\n)\s*(?:type\s+Query\b|schema\s*\{|extend\s+type\s+Query\b)/.test(text) ? { value: "graphql", ...clientOnly(clientCopy) } : { value: "graphql" };
  }
  return null;
}

/**
 * Whether an ownership file (such as CODEOWNERS) names an owner on any line. Only the fact is
 * exported, never who: which identifiers are organization-specific team names is decided by a
 * configured `owners` rule, not by a pattern built in here.
 */
export function hasOwnershipEntries(text: string): boolean {
  for (const raw of linesOf(text)) {
    const line = raw.replace(/\s#.*$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.split(/\s+/).length > 1) return true;
  }
  return false;
}
