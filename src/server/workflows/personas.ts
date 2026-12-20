import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { envVar } from "@shared/harness-runtime.mjs";
import type { CreatePersona, UpdatePersona } from "@shared/protocol.ts";
import { LLM_RUNNER_IDS, isLlmRunnerId, llmRunnerHonoured, resolveLlmRunner } from "@shared/llm.ts";
import type { LlmRunnerAvailability, LlmRunnerId, ResolvedLlmRunner } from "@shared/llm.ts";
import { resolveModelChoice } from "@shared/model-choice.ts";
import { guardProviderModel } from "@shared/model.ts";
import type { ResolvedModel } from "@shared/model-choice.ts";
import {
  WORKFLOW_PERSONA_MODEL_ENV,
  workflowPersonaModelSpec,
  nodeExecutionOverride,
  normalizePersonaName,
  personaDescriptionFromDocument,
  personaEffortLevels,
  resolvePersonaEffort,
  personaNameFromDocument,
  personaUpstreamState,
} from "@shared/workflow.ts";
import type {
  Persona,
  PersonaDefaultsView,
  PersonaDriftView,
  PersonaExecutionView,
  PersonaView,
  WorkflowNodeExecutionOverride,
} from "@shared/workflow.ts";
import type { TaskStatus } from "@shared/types.ts";
import type { Registry } from "../registry.ts";
import { codexProviderModelIds } from "../harness/model-catalog-service.ts";
import { liveLlmRunnerAvailable, llmRunnerChoice } from "../llm/config.ts";
import { enumeratePluginPersonaDocuments } from "../plugins/persona-sources.ts";
import { WorkflowStore } from "./store.ts";
import type { PersonaStoreWrite } from "./store.ts";
import { repositoryAccessRule, type FlagDisabledRefusal } from "./authoring-rules.ts";

/**
 * A catalog's post-write effect (C6): called once after a Persona or Session Action write has
 * published its own upsert. The daemon points both catalogs at `WorkflowManager.refreshSummaries`.
 */
export type CatalogChangeListener = () => void;
import { readImportedSource, readPersonaSourceHash } from "./persona-import.ts";
import type { PersonaImportCatalog } from "./persona-import.ts";
import { afterCommit } from "./post-commit.ts";

/**
 * What one boot-time catalog reconciliation did, for the log line that reports it.
 *
 * Both halves are worth reporting for the same reason: eleven reviewers appearing in a library
 * unannounced is a surprise, and so is one of them NOT appearing. `skipped` is how an operator
 * whose own `Reviewer` won a name conflict finds out why the catalog looks incomplete.
 */
export interface PluginPersonaSyncResult {
  imported: Array<{ id: string; name: string }>;
  skipped: Array<{ sourceKey: string; reason: string }>;
  /** Source directories whose document count hit the enumerator's ceiling. */
  truncated: string[];
}

export type PersonaMutation =
  | { ok: true; persona: PersonaView }
  | {
      ok: false;
      /**
       * `not_imported` is the one refusal here that the store never produces: it is a policy
       * fact about a row that is otherwise perfectly writable - it was authored in the editor,
       * so there is no source file to re-read. Like `builtin`, no retry clears it, and the
       * route says what would (import creates a Persona that has one).
       */
      reason:
        | "not_found"
        | "revision_conflict"
        | "name_conflict"
        | "archived"
        | "builtin"
        | "not_imported"
        // The merged provider and model do not offer the patch's effort. A policy refusal
        // like `builtin`: no retry clears it, only a different effort, provider or model.
        | "unsupported_effort";
      current: PersonaView | null;
    }
  // `repositoryAccessRule` (`authoring-rules.ts`): the write asked for repository access while
  // the preview is off. Checked before anything is read, so it names no current row.
  | (FlagDisabledRefusal & { ok: false; current: null });

function resolvePersonaModel(
  runner: LlmRunnerId,
  model: string | null | undefined,
  envModel: string | null | undefined,
): ResolvedModel {
  const spec = workflowPersonaModelSpec(runner, codexProviderModelIds());
  const resolved = resolveModelChoice(spec, model, envModel);
  // A saved pair outlives the provider it was saved for: a Gemini Persona whose provider
  // fell back to Claude still carries `gemini-2.5-pro`. Never hand another provider's model
  // to this one. The stored Persona is untouched, so the pair returns when the gate reopens.
  if (guardProviderModel(runner, resolved.id, "balanced").unsupported === null) return resolved;
  return { id: spec.fallback, source: "default" };
}

/**
 * Resolve the exact provider/model a fresh Persona call would use.
 *
 * Parameters are injectable so contract tests can exercise the ladder without reading app config
 * or process environment. Production callers omit them and get the live values per call.
 */
export function resolvePersonaExecution(
  // `effort` optional so a published snapshot written before effort existed resolves as-is.
  persona: Pick<Persona, "runner" | "model"> & { effort?: Persona["effort"] },
  appRunner: ResolvedLlmRunner = llmRunnerChoice(),
  envModel: string | null | undefined = envVar(WORKFLOW_PERSONA_MODEL_ENV),
): PersonaExecutionView {
  const runner =
    persona.runner === null
      ? appRunner
      : resolveLlmRunner(persona.runner as string, undefined, liveLlmRunnerAvailable);
  const model = resolvePersonaModel(runner.id, persona.model, envModel);
  return { runner, model, effort: resolvePersonaEffort(runner.id, model.id, persona.effort) };
}

/**
 * The provider and model ONE published Persona node runs under.
 *
 * A narrow composition over `resolvePersonaExecution` rather than a second ladder. Without an
 * override this delegates verbatim, so the app/environment fallback ranking keeps its single
 * owner and every non-workflow caller of that function is untouched. With one, the node's
 * explicit pair wins outright - over the Persona, over app config, and over the environment -
 * because that is the only reading of "this workflow chose this model" that survives someone
 * else editing the Persona afterwards.
 *
 * Both halves are reported as `config`, which is honest: they came from stored configuration
 * an operator wrote, exactly like a Persona's own override does. The distinction the UI draws
 * - Persona default versus workflow override - is a question about which OBJECT holds the
 * value, not about which layer of the fallback ladder won, and the version already answers it
 * by carrying the two separately.
 *
 * `resolvePersona` is injectable so the engine can keep passing its own test seam through.
 */
export function resolveWorkflowNodeExecution<P extends Pick<Persona, "runner" | "model">>(
  node: { persona: P; executionOverride?: WorkflowNodeExecutionOverride },
  resolvePersona: (persona: P) => PersonaExecutionView = resolvePersonaExecution,
  available: LlmRunnerAvailability = liveLlmRunnerAvailable,
): PersonaExecutionView {
  const override = nodeExecutionOverride(node);
  if (!override) return resolvePersona(node.persona);
  // An override pinned to a runner that may not run new work (a preview provider whose flag is
  // off) is kept in the published graph but not honoured: the node runs as its Persona would,
  // and says which id it dropped, exactly as the Persona, job and Foreman ladders do. Turning
  // the flag back on restores the override with no edit.
  if (!llmRunnerHonoured(override.runner, available)) {
    const inherited = resolvePersona(node.persona);
    return { ...inherited, runner: { ...inherited.runner, unknown: override.runner } };
  }
  return {
    runner: { id: override.runner, source: "config", unknown: null },
    model: { id: override.model, source: "config" },
    // The override replaces the Persona's whole choice, effort included: an override without
    // one runs at the provider default, never at a level the Persona picked for another model.
    effort: resolvePersonaEffort(override.runner, override.model, override.effort),
  };
}

export function resolvePersonaDefaults(
  appRunner: ResolvedLlmRunner = llmRunnerChoice(),
  envModel: string | null | undefined = envVar(WORKFLOW_PERSONA_MODEL_ENV),
): PersonaDefaultsView {
  return {
    runner: appRunner,
    models: Object.fromEntries(LLM_RUNNER_IDS.map((runner) => [
      runner,
      resolvePersonaModel(runner, null, envModel),
    ])) as Record<LlmRunnerId, PersonaDefaultsView["models"][LlmRunnerId]>,
  };
}

export function personaView(
  persona: Persona,
  appRunner?: ResolvedLlmRunner,
  envModel?: string | null,
): PersonaView {
  return {
    ...persona,
    execution: resolvePersonaExecution(persona, appRunner, envModel),
  };
}

/** Task statuses after which a task never launches its Persona again. */
export const PERSONA_USE_ENDED_TASK_STATUSES = ["done", "cancelled"] as const satisfies readonly TaskStatus[];

/** What reads a Persona live (C4): the residents and the open tasks that name it. */
export interface PersonaUses {
  residents: Array<{ profileId: string; name: string }>;
  tasks: Array<{ taskId: string; title: string; status: TaskStatus }>;
}

/** Policy, identity, effective-model projection, and Registry/SSE ownership for Personas. */
export class PersonaManager {
  private catalogChanged: CatalogChangeListener | null = null;

  constructor(
    private readonly registry: Registry,
    readonly store = new WorkflowStore(),
  ) {
    registry.initializePersonas(this.store.personaCatalog().map((persona) => personaView(persona)));
  }

  /**
   * What runs once after every Persona write has published its upserts: the daemon refreshes
   * workflow summaries here, because a Persona write can add or clear a draft's diagnostics and
   * change Version history's staleness. Set once the workflow manager exists, which is after
   * this manager is built.
   */
  setCatalogChangeListener(listener: CatalogChangeListener | null): void {
    this.catalogChanged = listener;
  }

  list(includeArchived = false): PersonaView[] {
    return this.store.listPersonas(includeArchived).map((persona) => personaView(persona));
  }

  get(id: string): PersonaView | null {
    const persona = this.store.getPersona(id);
    return persona ? personaView(persona) : null;
  }

  defaults(): PersonaDefaultsView {
    return resolvePersonaDefaults();
  }

  /**
   * Who reads this Persona live, and so would see an edit at once (C4 in
   * `docs/plans/mcp-workflow-authoring/phased-plan.md`, `personaUses` in its source plan):
   * resident profiles that are not archived and whose current revision names it, and tasks that
   * name it and are neither done nor cancelled. A failed task counts: a retry launches it again.
   * Published versions and ensembles hold frozen copies and do not count.
   */
  uses(personaId: string): PersonaUses {
    const uses = this.store.personaUses(personaId, PERSONA_USE_ENDED_TASK_STATUSES);
    return { residents: uses.residents, tasks: uses.tasks as PersonaUses["tasks"] };
  }

  // Effort optional for in-process callers that predate it; the HTTP body always carries one.
  create(
    input: Omit<CreatePersona, "effort"> & { effort?: CreatePersona["effort"] },
    now = Date.now(),
  ): PersonaMutation {
    const flagRefusal = repositoryAccessRule("create", input.repositoryAccess);
    if (flagRefusal) return { ok: false, ...flagRefusal, current: null };
    if (input.effort && !personaEffortLevels(input.runner, input.model).includes(input.effort)) {
      return { ok: false, reason: "unsupported_effort", current: null };
    }
    return this.publish(
      this.store.insertPersona({
        ...input,
        id: randomUUID(),
        normalizedName: normalizePersonaName(input.name),
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  setRepositoryAccess(id: string, input: { expectedAccessRevision: number; repositoryAccess: NonNullable<CreatePersona["repositoryAccess"]> }): PersonaMutation {
    const flagRefusal = repositoryAccessRule("set", input.repositoryAccess);
    if (flagRefusal) return { ok: false, ...flagRefusal, current: null };
    return this.publish(this.store.setPersonaRepositoryAccess(id, input.expectedAccessRevision, input.repositoryAccess, Date.now()));
  }

  update(id: string, input: UpdatePersona, now = Date.now()): PersonaMutation {
    const { expectedRevision, ...patch } = input;
    const refused = this.unsupportedEffort(id, input);
    if (refused) return refused;
    const result = this.store.updatePersonaCas(
      id,
      expectedRevision,
      input.name === undefined
        ? patch
        : { ...patch, name: input.name, normalizedName: normalizePersonaName(input.name) },
      now,
    );
    return this.publish(result);
  }

  /**
   * Refuse a patch whose effort the MERGED provider and model do not offer.
   *
   * Here rather than in `UpdatePersonaSchema` because a patch may name only one of the three
   * fields. Checked only against the revision the patch names: a stale patch is the store's
   * `revision_conflict` to report, and validating it against a row it would not apply to
   * could only produce a misleading refusal.
   */
  private unsupportedEffort(id: string, input: UpdatePersona): PersonaMutation | null {
    if (!("effort" in input || "runner" in input || "model" in input)) return null;
    const current = this.store.getPersona(id);
    if (!current || current.revision !== input.expectedRevision) return null;
    // A stored id from a newer build has no capability entry; check it as inherited, as the editor offers it.
    const storedRunner = current.runner !== null && isLlmRunnerId(current.runner) ? current.runner : null;
    const runner = "runner" in input ? input.runner ?? null : storedRunner;
    const model = "model" in input ? input.model ?? null : current.model;
    const effort = "effort" in input ? input.effort ?? null : current.effort;
    if (!effort || personaEffortLevels(runner, model).includes(effort)) return null;
    return { ok: false, reason: "unsupported_effort", current: personaView(current) };
  }

  archive(id: string, expectedRevision: number, now = Date.now()): PersonaMutation {
    return this.publish(this.store.archivePersonaCas(id, expectedRevision, now));
  }

  /**
   * Import a Markdown document from a path on THIS machine as a new Persona.
   *
   * The name and description are derived through the same two functions the built-in catalog
   * and the browser's **Import .md** use, so one document arrives under one name however it
   * got here. The guidance is the exact decoded bytes; `create` then applies every ordinary
   * rule - name reservation, the guidance ceiling, revision 1 - because an imported Persona is
   * an ordinary Persona that happens to remember where it came from.
   *
   * Throws `PersonaImportError` for anything wrong with the PATH, which is not a mutation
   * refusal and must not be flattened into one: "no file there" and "a Persona already owns
   * this name" send an operator to two different places.
   */
  async importFromFile(
    sourcePath: string,
    now = Date.now(),
    catalog: PersonaImportCatalog | null = null,
  ): Promise<PersonaMutation> {
    const { source, provenance } = await readImportedSource(sourcePath, now, catalog);
    const name = personaNameFromDocument(
      source.guidanceMarkdown,
      // The filename without its extension, exactly as the browser import falls back, so a
      // document with no heading is named after the file an operator can see.
      basename(source.sourcePath).replace(/\.(?:md|markdown|mdown)$/i, "").trim()
        || "Imported Persona",
    );
    return this.publish(
      this.store.insertPersona({
        id: randomUUID(),
        name,
        normalizedName: normalizePersonaName(name),
        description: personaDescriptionFromDocument(source.guidanceMarkdown),
        guidanceMarkdown: source.guidanceMarkdown,
        runner: null,
        model: null,
        effort: null,
        createdAt: now,
        updatedAt: now,
        provenance,
      }),
    );
  }

  /**
   * Adopt every Persona document the installed plugin catalogs offer, once, at boot.
   *
   * Reconciliation rather than import: it runs on every start, and the only thing it may do to a
   * document it has seen before is nothing. `personaSourceKeys` is what "seen before" means, and
   * it counts archived rows, so the three interesting cases all fall out of one lookup:
   *
   * - Never seen: import it, with the catalog's identity in provenance.
   * - Present: skip. If the upstream file has changed, that is the drift badge's job to say and
   *   the operator's call to adopt - a boot that silently rewrote a reviewer's authority would be
   *   the exact surprise the provenance feature was built to prevent.
   * - Archived: skip, permanently. The operator said no.
   *
   * Every failure is per-document and reported rather than thrown. A name an operator already
   * uses, a document that has stopped being readable, a directory that moved: each costs one
   * Persona and none may take the daemon's boot - or the other ten documents - down with it. The
   * name conflict in particular is expected in normal use, because these roles have plain titles
   * like `Reviewer` that an operator may well have authored first, and THEIR row wins.
   */
  async syncFromPluginCatalogs(
    now = Date.now(),
    enumerate = enumeratePluginPersonaDocuments,
  ): Promise<PluginPersonaSyncResult> {
    const { documents, truncated } = await enumerate();
    const known = this.store.personaSourceKeys();
    const result: PluginPersonaSyncResult = { imported: [], skipped: [], truncated };
    for (const document of documents) {
      if (known.has(document.sourceKey)) continue;
      let outcome: PersonaMutation;
      try {
        outcome = await this.importFromFile(document.sourcePath, now, {
          sourceKey: document.sourceKey,
          catalogLabel: document.catalogLabel,
          pluginVersion: document.pluginVersion,
        });
      } catch (cause) {
        result.skipped.push({
          sourceKey: document.sourceKey,
          reason: cause instanceof Error ? cause.message : String(cause),
        });
        continue;
      }
      if (outcome.ok) {
        result.imported.push({ id: outcome.persona.id, name: outcome.persona.name });
        // Guard against a catalog that offers two documents deriving the same name: the second
        // would otherwise conflict with the first and be reported as an operator's collision.
        known.add(document.sourceKey);
        continue;
      }
      result.skipped.push({
        sourceKey: document.sourceKey,
        reason: outcome.reason === "name_conflict"
          ? `a Persona named ${outcome.current?.name ?? "the same thing"} already exists`
          : outcome.reason,
      });
    }
    return result;
  }

  /**
   * Re-read an imported Persona's source and store it as a new revision.
   *
   * Guidance and provenance, and deliberately NOT the name or description. Both of those are
   * catalog identity the operator owns from the moment of import - they can edit either - and
   * overwriting them here would be the silent change this whole feature exists to avoid. It
   * would also be able to FAIL: a document whose heading now collides with another Persona
   * would refuse the write as a name conflict, leaving drift permanently un-adoptable. Renaming
   * stays an edit a human makes, next to the guidance they just adopted.
   *
   * CAS on `expectedRevision` like every other Persona write, so a re-import from a stale tab
   * loses to whatever landed first instead of overwriting it.
   */
  async reimport(id: string, expectedRevision: number, now = Date.now()): Promise<PersonaMutation> {
    const current = this.get(id);
    if (!current) return { ok: false, reason: "not_found", current: null };
    if (current.builtin) return { ok: false, reason: "builtin", current };
    if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
    if (current.provenance === null) return { ok: false, reason: "not_imported", current };
    // Read BEFORE the write, so a source that has gone missing refuses the whole re-import
    // rather than bumping a revision to the guidance it already had.
    const { source, provenance } = await readImportedSource(current.provenance.sourcePath, now);
    return this.publish(
      this.store.updatePersonaCas(
        id,
        expectedRevision,
        { guidanceMarkdown: source.guidanceMarkdown, provenance },
        now,
      ),
    );
  }

  /**
   * Ask the disk what every imported Persona's source says now.
   *
   * Read per request rather than remembered, for `skillDrift`'s reason: a badge computed once
   * at startup is a claim about a file that nobody has looked at since, and this one is about
   * whether a reviewer's authority still matches the document it was adapted from. Archived
   * rows are skipped - they are read-only and cannot be re-imported, so a badge on one would
   * name work that cannot be done - and so are built-ins, which have no source path at all.
   *
   * One bounded read per imported Persona, hashed and compared. The reply carries verdicts
   * only: no paths, no document text, nothing that grows with the file.
   */
  async drift(): Promise<PersonaDriftView[]> {
    const imported = this.store.listPersonas().flatMap((persona) =>
      !persona.builtin && persona.archivedAt === null && persona.provenance !== null
        ? [{ id: persona.id, provenance: persona.provenance }]
        : []);
    return await Promise.all(imported.map(async ({ id, provenance }) => {
      const contentSha256 = await readPersonaSourceHash(provenance.sourcePath);
      return {
        id,
        upstream: personaUpstreamState(
          provenance,
          contentSha256 === null ? null : { contentSha256 },
        ),
      };
    }));
  }

  /** Re-project effective values after the app-wide provider or Codex fallback changes. */
  refreshExecution(): void {
    for (const persona of this.store.personaCatalog()) {
      this.registry.upsertPersona(personaView(persona));
    }
  }

  /**
   * Write new guidance, compare-and-set, inside whatever transaction the caller holds, and
   * publish nothing. A resident's approved instruction change commits this together with the
   * review answer that approved it, then calls `announce` once that transaction has committed:
   * an SSE frame cannot be rolled back.
   */
  writeGuidance(id: string, expectedRevision: number, guidanceMarkdown: string, now = Date.now()): PersonaStoreWrite {
    return this.store.updatePersonaCas(id, expectedRevision, { guidanceMarkdown }, now);
  }

  /**
   * Publish a Persona whose write has already committed elsewhere, such as a resident's approved
   * instruction change, then run the same post-write effects as a write through this manager.
   */
  announce(persona: Persona): void {
    afterCommit(() => {
      this.registry.upsertPersona(personaView(persona));
      this.catalogChanged?.();
    });
  }

  private publish(result: PersonaStoreWrite): PersonaMutation {
    if (!result.ok) {
      return {
        ...result,
        current: result.current ? personaView(result.current) : null,
      };
    }
    const view = personaView(result.persona);
    // After the commit when the write joined a caller's transaction (`post-commit.ts`).
    afterCommit(() => {
      // Archive is an upsert: the row remains addressable and its archived state is live data.
      this.registry.upsertPersona(view);
      for (const persona of this.store.personaCatalog()) {
        if (persona.builtin) this.registry.upsertPersona(personaView(persona));
      }
      this.catalogChanged?.();
    });
    return { ok: true, persona: view };
  }
}
