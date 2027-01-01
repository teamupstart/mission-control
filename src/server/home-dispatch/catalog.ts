import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { kindAfterWork } from "@shared/after-work.ts";
import { HOME_DISPATCH_KIND_ORDER } from "@shared/dispatch-options.ts";
import { BUILTIN_WORKFLOW_ID_PREFIX, isBuiltinWorkflowId, v1TwinOf } from "@shared/builtin-workflow.ts";
import {
  AFTER_WORK_DEFAULT,
  AFTER_WORK_NONE,
  CATALOG_NAMES,
  CATALOG_SCHEMAS,
  assignSlugs,
  type CatalogByName,
  type CatalogName,
} from "@shared/home-dispatch-catalog.ts";
import { effortPickerLevels } from "@shared/harness-capabilities.ts";
import { HARNESS_MODEL_CATALOG, modelLabel } from "@shared/model.ts";
import { BUILTIN_RESIDENT_PROFILE_ID_PREFIX } from "@shared/residents.ts";
import { TASK_KIND_INFO, type BuiltinWorkflowDefaults } from "@shared/task.ts";
import type { WorkflowEngine } from "@shared/workflow.ts";
import { AGENT_TYPES, DEFAULT_TASK_KIND, type AgentType, type TaskKind } from "@shared/types.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, setAppConfig } from "../db.ts";
import { resolveDispatchModel } from "../harnesses.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy } from "../workflows/config.ts";
import { repoNameOf, sameRepo } from "./inbox.ts";
import { defaultPlanStorage, publishedWorkflows } from "./options.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/catalog/:name`: the named values each option accepts, read from the registry that
// owns them. `mctl get` prints these and every `mctl` command resolves a named option against
// them, so a kind, workflow, provider, model, Persona, repository or profile added to its registry
// is listed and accepted with nothing changed in the CLI. Nothing here writes.

/** The id of a built-in item is `<prefix><slug>`; the slug is what the owner states. */
function statedSlug(id: string, prefix: string): string | null {
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

/** The slug of a built-in workflow. V2's is its V1 twin's with `-v2` behind it. */
function builtinSlug(id: string): string | null {
  const twin = v1TwinOf(id);
  return twin ? `${statedSlug(twin, BUILTIN_WORKFLOW_ID_PREFIX)}-v2` : statedSlug(id, BUILTIN_WORKFLOW_ID_PREFIX);
}

/** Slugs `After work` keeps for itself, so no workflow can take them. */
const AFTER_WORK_RESERVED = [AFTER_WORK_NONE, AFTER_WORK_DEFAULT];

export function kindsCatalog(): CatalogByName["kinds"] {
  return {
    kinds: HOME_DISPATCH_KIND_ORDER.map((kind) => ({
      slug: kind,
      name: TASK_KIND_INFO[kind].label,
      blurb: TASK_KIND_INFO[kind].blurb,
      default: kind === DEFAULT_TASK_KIND,
    })),
  };
}

/** What the workflows catalog reads: the published workflows and the operator's After work rows. */
export interface WorkflowsFacts {
  workflows: ReadonlyArray<{ id: string; name: string; engine?: WorkflowEngine }>;
  configured: ReturnType<typeof getWorkflowPolicy>["kindWorkflowDefaults"];
  builtinDefaults: BuiltinWorkflowDefaults;
  planStorage: "repository" | "local";
}

export function workflowsCatalog(facts: WorkflowsFacts, ledger: Record<string, string> = {}): CatalogByName["workflows"] {
  const slugs = assignSlugs(
    facts.workflows,
    // V2's name is "Name (V2)", so its slug ends in `-v2` like that, also when it needs a tag.
    (workflow) => ({
      stated: builtinSlug(workflow.id), name: workflow.name, identity: workflow.id,
      ...(workflow.engine === "v2" ? { suffix: "-v2" } : {}),
    }),
    AFTER_WORK_RESERVED,
    ledger,
  );
  const defaults = new Map<string, TaskKind[]>();
  for (const kind of HOME_DISPATCH_KIND_ORDER) {
    const id = kindAfterWork(kind, facts.configured, facts.builtinDefaults, facts.planStorage);
    if (id) defaults.set(id, [...(defaults.get(id) ?? []), kind]);
  }
  return {
    workflows: facts.workflows.map((workflow, index) => ({
      slug: slugs[index]!,
      name: workflow.name,
      id: workflow.id,
      builtin: isBuiltinWorkflowId(workflow.id),
      defaultForKinds: defaults.get(workflow.id) ?? [],
    })),
  };
}

/** One model a provider offers: its catalog id and the label a person reads. */
export interface ModelChoice {
  id: string;
  label: string;
}

/** Reuse the catalog's display name, with the existing label for a model outside the catalog. */
export function catalogModelLabel(
  model: string | null | undefined,
  choices: readonly ModelChoice[],
  fallback = modelLabel(model),
): string | null {
  return choices.find((choice) => choice.id === model)?.label ?? fallback;
}

/** Session reads use the last discovered catalog so a slow provider probe cannot block them. */
export function modelChoicesSnapshot(deps: Pick<HomeDispatchDeps, "modelCatalogs">): Record<AgentType, readonly ModelChoice[]> {
  const choices: Record<AgentType, readonly ModelChoice[]> = { ...HARNESS_MODEL_CATALOG };
  for (const agent of AGENT_TYPES) {
    choices[agent] = deps.modelCatalogs?.modelChoicesSnapshot(agent) ?? choices[agent];
  }
  return choices;
}

/**
 * The models each provider offers a dispatch right now: the dashboard's aggregate catalog, so a Pi
 * or Codex model discovered from this installation is offered and accepted here as it is in the
 * dashboard. Falls back to the shipped choices when the service is absent or fails, as the
 * dashboard does.
 */
export async function liveModelChoices(deps: Pick<HomeDispatchDeps, "modelCatalogs">): Promise<Record<AgentType, readonly ModelChoice[]>> {
  const choices: Record<AgentType, readonly ModelChoice[]> = { claude: [], codex: [], pi: [], gemini: [], factory: [] };
  let live: Awaited<ReturnType<NonNullable<HomeDispatchDeps["modelCatalogs"]>["getCatalogs"]>> | null = null;
  try {
    live = (await deps.modelCatalogs?.getCatalogs()) ?? null;
  } catch {
    live = null;
  }
  for (const agent of AGENT_TYPES) choices[agent] = live ? live[agent].choices : HARNESS_MODEL_CATALOG[agent];
  return choices;
}

export function modelsCatalog(choices?: Record<AgentType, readonly ModelChoice[]>): CatalogByName["models"] {
  return {
    providers: AGENT_TYPES.map((agent) => {
      const fallback = resolveDispatchModel(agent, null, null, DEFAULT_TASK_KIND);
      const defaultLabel = modelLabel(fallback);
      return {
        slug: agent,
        name: AGENT_IDENTITY[agent].label,
        models: (choices?.[agent] ?? HARNESS_MODEL_CATALOG[agent]).map((choice) => ({
          slug: choice.id,
          name: choice.label,
          default: fallback !== null && (choice.id === fallback || choice.label === defaultLabel),
        })),
        efforts: [...effortPickerLevels(agent, null)],
      };
    }),
  };
}

export function personasCatalog(
  personas: ReadonlyArray<{ id: string; name: string; builtin?: boolean }>,
  ledger: Record<string, string> = {},
): CatalogByName["personas"] {
  const slugs = assignSlugs(
    personas,
    (persona) => ({
      stated: persona.builtin ? statedSlug(persona.id, "builtin:") : null,
      name: persona.name,
      identity: persona.id,
    }),
    [],
    ledger,
  );
  return {
    personas: personas.map((persona, index) => ({
      slug: slugs[index]!,
      name: persona.name,
      id: persona.id,
      builtin: persona.builtin === true,
    })),
  };
}

export function profilesCatalog(
  profiles: ReadonlyArray<{ id: string; name: string; builtin?: boolean }>,
  ledger: Record<string, string> = {},
): CatalogByName["profiles"] {
  const slugs = assignSlugs(
    profiles,
    (profile) => ({
      stated: profile.builtin ? statedSlug(profile.id, BUILTIN_RESIDENT_PROFILE_ID_PREFIX) : null,
      name: profile.name,
      identity: profile.id,
    }),
    [],
    ledger,
  );
  return {
    profiles: profiles.map((profile, index) => ({
      slug: slugs[index]!,
      name: profile.name,
      id: profile.id,
      builtin: profile.builtin === true,
    })),
  };
}

/**
 * `hereRoot` is the repository root holding the caller's working directory: that repository is the
 * default. `pathRoot`, when the caller asked about a path, is that path's repository root as the
 * daemon resolves it (through symlinks); the catalog repository it is, or is the same as, comes
 * back as `pathMatch`, so no client compares path text.
 */
export function reposCatalog(
  paths: readonly string[],
  hereRoot: string | null,
  pathRoot?: string | null,
  ledger: Record<string, string> = {},
): CatalogByName["repos"] {
  const slugs = assignSlugs(paths, (path) => ({ name: repoNameOf(path) ?? path, identity: path }), [], ledger);
  const same = (path: string, root: string | null | undefined): boolean => root != null && (path === root || sameRepo(path, root));
  return {
    repos: paths.map((path, index) => ({
      slug: slugs[index]!,
      name: repoNameOf(path) ?? path,
      path,
      default: same(path, hereRoot),
    })),
    ...(pathRoot === undefined ? {} : { pathMatch: paths.find((path) => same(path, pathRoot)) ?? null }),
  };
}

/** The workspace repositories, or none when the scan cannot run, as the dispatch dialog does. */
async function workspaceRepoPaths(): Promise<string[]> {
  try {
    return await listRepos();
  } catch {
    return [];
  }
}

/**
 * Gathers everything a catalog is built from, which is where the awaiting happens, and answers the
 * step that gives its items slugs. That step is synchronous, so the handler can read the stored
 * ledger, allocate and store in one go with no other request between.
 */
async function gather(
  name: CatalogName,
  deps: HomeDispatchDeps,
  here: string | undefined,
  path: string | undefined,
): Promise<(ledger: Record<string, string>) => CatalogByName[CatalogName]> {
  switch (name) {
    case "kinds":
      return () => kindsCatalog();
    case "workflows": {
      const facts = {
        workflows: publishedWorkflows(deps),
        configured: getWorkflowPolicy().kindWorkflowDefaults,
        builtinDefaults: builtinWorkflowDefaults(),
        planStorage: defaultPlanStorage(),
      };
      return (ledger) => workflowsCatalog(facts, ledger);
    }
    case "models": {
      const choices = await liveModelChoices(deps);
      return () => modelsCatalog(choices);
    }
    case "personas": {
      const personas = deps.personas?.list() ?? [];
      return (ledger) => personasCatalog(personas, ledger);
    }
    case "profiles": {
      const profiles = deps.registry.listResidentProfiles().filter((profile) => profile.archivedAt === null);
      return (ledger) => profilesCatalog(profiles, ledger);
    }
    case "repos": {
      const paths = await workspaceRepoPaths();
      const hereRoot = here ? await resolveRepoRoot(here) : null;
      const pathRoot = path === undefined ? undefined : await resolveRepoRoot(path);
      return (ledger) => reposCatalog(paths, hereRoot, pathRoot, ledger);
    }
  }
}

/** The slugs a built catalog lists, whichever of its lists carries them. */
function handedOut(built: CatalogByName[CatalogName]): string[] {
  const lists = built as unknown as Record<string, unknown>;
  for (const key of ["workflows", "personas", "profiles", "repos"]) {
    const list = lists[key];
    if (Array.isArray(list)) return list.map((entry: { slug: string }) => entry.slug);
  }
  return [];
}

function isCatalogName(value: string): value is CatalogName {
  return (CATALOG_NAMES as readonly string[]).includes(value);
}

/** `GET /dispatch/catalog/:name?here=<cwd>`. An unknown name is 404 and lists the names there are. */
export const catalogHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const name = c.req.param("name") ?? "";
  if (!isCatalogName(name)) return c.json({ error: `unknown catalog ${name}`, catalogs: CATALOG_NAMES }, 404);
  const allocate = await gather(name, deps, c.req.query("here"), c.req.query("path"));
  // Nothing awaits from here to the write: the row is read, the new slugs are allocated and the row
  // is stored in one step, so a request for another catalog cannot land between and be overwritten.
  // Any new slug is stored before the answer is sent, so a slug that was shown is the slug that
  // comes back, and one a removed item held is not reissued.
  const stored = getAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs) ?? {};
  const ledger: Record<string, string> = { ...stored[name] };
  const built = allocate(ledger);
  if (Object.keys(ledger).length !== Object.keys(stored[name] ?? {}).length) {
    setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { ...stored, [name]: ledger });
  }
  const current = new Set(handedOut(built));
  const retired = Object.values(ledger).filter((slug) => !current.has(slug));
  return c.json(CATALOG_SCHEMAS[name].parse(retired.length > 0 && name !== "kinds" && name !== "models" ? { ...built, retired } : built));
};
