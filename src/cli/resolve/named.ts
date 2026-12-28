import { isAbsolute, sep } from "node:path";
import {
  AFTER_WORK_DEFAULT,
  AFTER_WORK_NONE,
  CATALOG_SCHEMAS,
  type CatalogByName,
  type CatalogName,
} from "../../shared/home-dispatch-catalog.ts";
import { HARNESS_FAMILY_MODEL_CHOICES } from "../../shared/model.ts";
import type { AgentType } from "../../shared/types.ts";
import type { CliIo } from "../commands/types.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { nearest } from "../present/suggest.ts";

/**
 * The one resolver for named options. A command hands it what the person typed and gets back the
 * item, or the words and exit code to stop with. It accepts a stable slug or the exact display
 * name in any letter case and nothing else: no prefix, no fuzzy guess. Every choice comes from the
 * daemon's catalog (`GET /dispatch/catalog/:name`), which reads the registry that owns the item, so
 * this file keeps no table of kinds, workflows, providers, models, efforts, repositories, Personas
 * or profiles, and an item added to its registry is accepted here with no change.
 */

/** Long enough for a loaded machine, short enough that a stopped daemon is reported, not waited on. */
export const CATALOG_TIMEOUT_MS = 5000;

/** What a resolver answers: the item, or the message to print on stderr and the exit code to return. */
export type Named<T> = { ok: true; value: T } | { ok: false; message: string; code: 1 | 2 };

/** Reads one catalog. A daemon that cannot answer is exit 1 and says why, as every command does. */
export async function readCatalog<N extends CatalogName>(
  io: Pick<CliIo, "env" | "fetch" | "cwd">,
  name: N,
  /** Extra query values, such as the `path` a repository catalog resolves. */
  extra: Readonly<Record<string, string>> = {},
): Promise<Named<CatalogByName[N]>> {
  const params = new URLSearchParams(name === "repos" ? { here: io.cwd } : {});
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  const query = params.size > 0 ? "?" + params.toString() : "";
  const reading = await readDaemon(io, "/dispatch/catalog/" + name + query, CATALOG_TIMEOUT_MS);
  if (!reading.ok) return { ok: false, message: reading.problem, code: 1 };
  const parsed = CATALOG_SCHEMAS[name].safeParse(reading.body);
  if (!parsed.success) return { ok: false, message: UNREADABLE_ANSWER_PROBLEM, code: 1 };
  return { ok: true, value: parsed.data as CatalogByName[N] };
}

/** Prints a failed resolution as `mctl <command>: <message>` plus the usage line, and returns its exit code. */
export function failNamed(io: Pick<CliIo, "stderr">, command: string, usage: string, failure: Extract<Named<unknown>, { ok: false }>): number {
  io.stderr(`mctl ${command}: ${failure.message}\n${failure.code === 2 ? `usage: ${usage}\n` : ""}`);
  return failure.code;
}

function hit<C extends Choice>(noun: string, input: string, choices: readonly C[], listCommand: string, scope?: string, retired?: readonly string[]): Named<C> {
  const match = matchChoice(noun, input, choices, { listCommand, ...(scope ? { scope } : {}), ...(retired ? { retired } : {}) });
  return match.ok ? { ok: true, value: match.choice } : { ok: false, message: match.message, code: 2 };
}

export type KindChoice = Choice & { default: boolean };

export async function resolveKind(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<KindChoice>> {
  const catalog = await readCatalog(io, "kinds");
  if (!catalog.ok) return catalog;
  return hit("kind", input, catalog.value.kinds.map((k) => ({ slug: k.slug, label: k.name, default: k.default })), "mctl get kinds");
}

/** What After work names: a published workflow, no workflow, or the kind's own default. */
export type WorkflowChoice = Choice & { kind: "workflow" | "none" | "default"; id?: string };

export async function resolveWorkflow(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<WorkflowChoice>> {
  const catalog = await readCatalog(io, "workflows");
  if (!catalog.ok) return catalog;
  const choices: WorkflowChoice[] = [
    { slug: AFTER_WORK_NONE, label: "None", kind: "none" },
    { slug: AFTER_WORK_DEFAULT, label: "Default", kind: "default" },
    ...catalog.value.workflows.map((w): WorkflowChoice => ({ slug: w.slug, label: w.name, kind: "workflow", id: w.id })),
  ];
  return hit("workflow", input, choices, "mctl get workflows", undefined, catalog.value.retired);
}

export async function resolveProvider(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<Choice & { efforts: readonly string[] }>> {
  const catalog = await readCatalog(io, "models");
  if (!catalog.ok) return catalog;
  return hit("provider", input, catalog.value.providers.map((p) => ({ slug: p.slug, label: p.name, efforts: p.efforts })), "mctl get models");
}

/**
 * A model of the chosen provider. A model that exists but belongs to another provider is refused
 * with the provider it belongs to, so a pairing that can never run is never sent to the daemon.
 */
export async function resolveModel(
  io: Pick<CliIo, "env" | "fetch" | "cwd">,
  input: string,
  provider: string,
  options: { allowFamilyAliases?: boolean } = {},
): Promise<Named<Choice>> {
  const catalog = await readCatalog(io, "models");
  if (!catalog.ok) return catalog;
  const owner = catalog.value.providers.find((p) => p.slug === provider);
  if (!owner) return { ok: false, message: `unknown provider ${provider}. Run \`mctl get models\` to list them.`, code: 2 };
  const familyChoices = (slug: string): Choice[] => options.allowFamilyAliases
    ? (HARNESS_FAMILY_MODEL_CHOICES[slug as AgentType] ?? []).map((choice) => ({ slug: choice.id, label: choice.label }))
    : [];
  const own: Choice[] = [...familyChoices(owner.slug), ...owner.models.map((m) => ({ slug: m.slug, label: m.name }))];
  const found = matchChoice("model", input, own);
  if (found.ok) return { ok: true, value: found.choice };
  const wanted = input.trim().toLowerCase();
  for (const other of catalog.value.providers) {
    if (other.slug === provider) continue;
    const otherChoices = [...familyChoices(other.slug), ...other.models.map((m) => ({ slug: m.slug, label: m.name }))];
    const there = otherChoices.find((m) => m.slug.toLowerCase() === wanted || m.label.toLowerCase() === wanted);
    if (there) {
      return {
        ok: false,
        code: 2,
        message: `model ${input} belongs to ${other.name} (${other.slug}), not ${owner.name}. Run \`mctl get models\` to list each provider's models.`,
      };
    }
  }
  return hit("model", input, own, "mctl get models", `for ${owner.name}`);
}

export async function resolveEffort(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string, provider: string): Promise<Named<Choice>> {
  const catalog = await readCatalog(io, "models");
  if (!catalog.ok) return catalog;
  const owner = catalog.value.providers.find((p) => p.slug === provider);
  if (!owner) return { ok: false, message: `unknown provider ${provider}. Run \`mctl get models\` to list them.`, code: 2 };
  if (owner.efforts.length === 0) return { ok: false, message: `${owner.name} has no effort levels to choose from`, code: 2 };
  return hit("effort", input, owner.efforts.map((e) => ({ slug: e, label: e })), "mctl get models", `for ${owner.name}`);
}

export type RepoChoice = Choice & { path: string };

/** Explicit path syntax: a separator, `.`, `..` or a leading `~`. A bare word is a name, even `.tools`. */
function isPathSyntax(input: string): boolean {
  return /[\\/]/.test(input) || input === "." || input === ".." || input.startsWith("~");
}

/**
 * `input` as an absolute path with its `..` segments left in place. `resolve()` would collapse
 * `link/..` to the link's parent as text, but the filesystem follows the link first, so the daemon
 * (which resolves through symlinks) must receive the segments as typed. `~` expands to the home directory.
 */
export function absolutePath(input: string, io: Pick<CliIo, "env" | "cwd">): string {
  const home = io.env.HOME ?? io.env.USERPROFILE ?? "";
  const expanded = home && (input === "~" || input.startsWith("~/")) ? home + input.slice(1) : input;
  if (isAbsolute(expanded)) return expanded;
  // Joined with the platform separator `isAbsolute` is judged by, never through `resolve()` or `join()`, which collapse `..`.
  return io.cwd.replace(/[\\/]+$/, "") + sep + expanded;
}

/**
 * A repository by name (slug or display name, exact catalog matches first, so a repository called
 * `.tools` is found by name), or by a path in explicit path syntax. The daemon resolves a path to
 * its repository root through symlinks and says which catalog repository that is.
 */
export async function resolveRepo(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<RepoChoice>> {
  const catalog = await readCatalog(io, "repos");
  if (!catalog.ok) return catalog;
  const choices: RepoChoice[] = catalog.value.repos.map((r) => ({ slug: r.slug, label: r.name, path: r.path }));
  const byName = matchChoice("repo", input, choices, { listCommand: "mctl get repos", ...(catalog.value.retired ? { retired: catalog.value.retired } : {}) });
  if (byName.ok) return { ok: true, value: byName.choice };
  if (!isPathSyntax(input)) return { ok: false, message: byName.message, code: 2 };

  const absolute = absolutePath(input, io);
  const resolved = await readCatalog(io, "repos", { path: absolute });
  if (!resolved.ok) return resolved;
  const match = choices.find((c) => c.path === resolved.value.pathMatch);
  if (match) return { ok: true, value: match };
  const close = nearest(absolute, choices, (c) => [c.path]);
  return {
    ok: false,
    code: 2,
    message: `no workspace repository holds the path ${input}.${close ? ` Did you mean ${close.slug}?` : ""} Run \`mctl get repos\` to list them.`,
  };
}

export type PersonaChoice = Choice & { id: string };

export async function resolvePersona(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<PersonaChoice>> {
  const catalog = await readCatalog(io, "personas");
  if (!catalog.ok) return catalog;
  return hit("persona", input, catalog.value.personas.map((p) => ({ slug: p.slug, label: p.name, id: p.id })), "mctl get personas", undefined, catalog.value.retired);
}

export async function resolveProfile(io: Pick<CliIo, "env" | "fetch" | "cwd">, input: string): Promise<Named<PersonaChoice>> {
  const catalog = await readCatalog(io, "profiles");
  if (!catalog.ok) return catalog;
  return hit("profile", input, catalog.value.profiles.map((p) => ({ slug: p.slug, label: p.name, id: p.id })), "mctl get profiles", undefined, catalog.value.retired);
}
