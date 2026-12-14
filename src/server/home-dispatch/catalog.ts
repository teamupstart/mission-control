import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { kindAfterWork } from "@shared/after-work.ts";
import { HOME_DISPATCH_KIND_ORDER } from "@shared/dispatch-options.ts";
import { BUILTIN_WORKFLOW_ID_PREFIX } from "@shared/builtin-workflow.ts";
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
import { TASK_KIND_INFO } from "@shared/task.ts";
import { AGENT_TYPES, DEFAULT_TASK_KIND, type TaskKind } from "@shared/types.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, setAppConfig } from "../db.ts";
import { resolveDispatchModel } from "../harnesses.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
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
  workflows: ReadonlyArray<{ id: string; name: string }>;
  configured: ReturnType<typeof getWorkflowPolicy>["kindWorkflowDefaults"];
  planStorage: "repository" | "local";
}

export function workflowsCatalog(facts: WorkflowsFacts, ledger: Record<string, string> = {}): CatalogByName["workflows"] {
  const slugs = assignSlugs(
    facts.workflows,
    (workflow) => ({ stated: statedSlug(workflow.id, BUILTIN_WORKFLOW_ID_PREFIX), name: workflow.name, identity: workflow.id }),
    AFTER_WORK_RESERVED,
    ledger,
  );
  const defaults = new Map<string, TaskKind[]>();
  for (const kind of HOME_DISPATCH_KIND_ORDER) {
    const id = kindAfterWork(kind, facts.configured, facts.planStorage);
    if (id) defaults.set(id, [...(defaults.get(id) ?? []), kind]);
  }
  return {
    workflows: facts.workflows.map((workflow, index) => ({
      slug: slugs[index]!,
      name: workflow.name,
      id: workflow.id,
      builtin: workflow.id.startsWith(BUILTIN_WORKFLOW_ID_PREFIX),
      defaultForKinds: defaults.get(workflow.id) ?? [],
    })),
  };
}

export function modelsCatalog(): CatalogByName["models"] {
  return {
    providers: AGENT_TYPES.map((agent) => {
      const fallback = resolveDispatchModel(agent, null, null, DEFAULT_TASK_KIND);
      const defaultLabel = modelLabel(fallback);
      return {
        slug: agent,
        name: AGENT_IDENTITY[agent].label,
        models: HARNESS_MODEL_CATALOG[agent].map((choice) => ({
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

async function build(
  name: CatalogName,
  deps: HomeDispatchDeps,
  here: string | undefined,
  path: string | undefined,
  ledger: Record<string, string>,
): Promise<CatalogByName[CatalogName]> {
  switch (name) {
    case "kinds":
      return kindsCatalog();
    case "workflows":
      return workflowsCatalog({
        workflows: publishedWorkflows(deps),
        configured: getWorkflowPolicy().kindWorkflowDefaults,
        planStorage: defaultPlanStorage(),
      }, ledger);
    case "models":
      return modelsCatalog();
    case "personas":
      return personasCatalog(deps.personas?.list() ?? [], ledger);
    case "profiles":
      return profilesCatalog(deps.registry.listResidentProfiles().filter((profile) => profile.archivedAt === null), ledger);
    case "repos":
      return reposCatalog(
        await workspaceRepoPaths(),
        here ? await resolveRepoRoot(here) : null,
        path === undefined ? undefined : await resolveRepoRoot(path),
        ledger,
      );
  }
}

function isCatalogName(value: string): value is CatalogName {
  return (CATALOG_NAMES as readonly string[]).includes(value);
}

/** `GET /dispatch/catalog/:name?here=<cwd>`. An unknown name is 404 and lists the names there are. */
export const catalogHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const name = c.req.param("name") ?? "";
  if (!isCatalogName(name)) return c.json({ error: `unknown catalog ${name}`, catalogs: CATALOG_NAMES }, 404);
  // The slugs already handed out for this catalog. Any new ones are stored before the answer is sent,
  // so a slug that was shown is the slug that comes back, and one a removed item held is not reissued.
  const stored = getAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs) ?? {};
  const ledger: Record<string, string> = { ...stored[name] };
  const built = await build(name, deps, c.req.query("here"), c.req.query("path"), ledger);
  if (Object.keys(ledger).length !== Object.keys(stored[name] ?? {}).length) {
    setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { ...stored, [name]: ledger });
  }
  return c.json(CATALOG_SCHEMAS[name].parse(built));
};
