import { workflowGraphFingerprint } from "../workflows/graph-fingerprint.ts";
import { emptyWorkflowCommandView } from "@shared/workflow.ts";
import type { CostConfig } from "@shared/protocol.ts";
import type { SkillsConfig } from "@shared/skills-config.ts";
import type { SettingsBackupDomainId } from "@shared/settings-backup-domains.ts";
import {
  canonicalSettingsBackupJson,
  SETTINGS_BACKUP_LIMITS,
  SettingsRestorePreviewSchema,
  type SettingsBackupEnvelopeV1,
  type SettingsRestorePreview,
} from "@shared/settings-backups.ts";
import { workflowEngineOf, WORKFLOW_CHECK_SLOTS } from "@shared/workflow.ts";
import type {
  Persona,
  SessionAction,
  WorkflowCommandView,
  WorkflowDefinition,
  WorkflowPolicy,
} from "@shared/workflow.ts";
import { HARNESS_LAUNCHED_TASK_KINDS, TASK_KIND_INFO } from "@shared/task.ts";
import type { WorkflowStore } from "../workflows/store.ts";
import {
  SETTINGS_BACKUP_CATALOGS,
  SettingsBackupPersonaSchema,
  SettingsBackupResidentProfileSchema,
  SettingsBackupSessionActionSchema,
  SettingsBackupWorkflowCommandSchema,
  SettingsBackupWorkflowDefinitionSchema,
  SettingsBackupWorkflowVersionSchema,
  parseSettingsCatalogPayload,
  type SettingsBackupPersona,
  type SettingsBackupResidentProfile,
  type SettingsBackupSessionAction,
  type SettingsBackupWorkflowCommand,
  type SettingsBackupWorkflowDefinition,
  type SettingsBackupWorkflowVersion,
} from "./catalogs.ts";
import {
  SETTINGS_CONFIG_BACKUP_ENTRIES,
  parseSettingPayload,
  stageSettingsConfigRestore,
  type StagedSettingsConfigRestore,
} from "./config-registry.ts";
import { validateSettingsBackupDomains } from "./format.ts";
import {
  RESIDENT_LIMITS,
  ResidentProfileRevisionSchema,
  canonicalResidentJson,
  isBuiltinResidentProfileId,
  type ResidentProfile,
} from "@shared/residents.ts";
import { listAllResidentProfiles, normalizeResidentName, storedResidentSettings } from "../residents/store.ts";

export interface MigratedSettingsBackup {
  snapshot: SettingsBackupEnvelopeV1;
  settings: Map<SettingsBackupDomainId, unknown>;
  personas: SettingsBackupPersona[];
  sessionActions: SettingsBackupSessionAction[];
  workflowCommands: SettingsBackupWorkflowCommand[];
  workflows: SettingsBackupWorkflowDefinition[];
  workflowVersions: SettingsBackupWorkflowVersion[];
  /**
   * Resident profiles, or null when the snapshot predates their domain. Null is not "none":
   * it means this snapshot says nothing about residents, so restore leaves them as they are.
   */
  residentProfiles: SettingsBackupResidentProfile[] | null;
}

export interface StagedSettingsBackup extends MigratedSettingsBackup {
  config: StagedSettingsConfigRestore[];
}

/**
 * Append-only migration dispatcher. V1 is the first published format, so its migration is
 * normalization through the current schemas and their historical defaults. A future reader
 * adds earlier-version steps here rather than rewriting evidence on disk.
 */
export function migrateSettingsBackupSnapshot(
  snapshot: SettingsBackupEnvelopeV1,
): MigratedSettingsBackup {
  validateSettingsBackupDomains(snapshot);
  const byDomain = new Map(snapshot.domains.map((entry) => [entry.domain, entry]));
  const settings = new Map<SettingsBackupDomainId, unknown>();
  for (const descriptor of SETTINGS_CONFIG_BACKUP_ENTRIES) {
    if (descriptor.backupDomain === null) throw new TypeError(`${descriptor.key} has no backup domain`);
    const entry = byDomain.get(descriptor.backupDomain);
    if (!entry && descriptor.optionalInSnapshot) continue;
    if (!entry) throw new TypeError(`Snapshot is missing domain ${descriptor.backupDomain}`);
    if (entry.version !== descriptor.snapshotVersion) {
      throw new TypeError(
        `Snapshot domain ${entry.domain} v${entry.version} has no deterministic migration`,
      );
    }
    settings.set(entry.domain, parseSettingPayload(descriptor, entry.payload));
  }
  for (const descriptor of SETTINGS_BACKUP_CATALOGS) {
    const entry = byDomain.get(descriptor.domain);
    if (!entry && "optional" in descriptor && descriptor.optional) continue;
    if (!entry) throw new TypeError(`Snapshot is missing domain ${descriptor.domain}`);
    if (entry.version !== descriptor.version) {
      throw new TypeError(
        `Snapshot domain ${entry.domain} v${entry.version} has no deterministic migration`,
      );
    }
    parseSettingsCatalogPayload(entry.domain, entry.payload);
  }
  const payload = (domain: SettingsBackupDomainId): unknown => byDomain.get(domain)?.payload;
  return {
    snapshot,
    settings,
    personas: SettingsBackupPersonaSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("personas")),
    sessionActions: SettingsBackupSessionActionSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("session-actions")),
    workflowCommands: SettingsBackupWorkflowCommandSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("workflow-commands")),
    workflows: SettingsBackupWorkflowDefinitionSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("workflow-definitions")),
    workflowVersions: SettingsBackupWorkflowVersionSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("workflow-versions")),
    residentProfiles: byDomain.has("resident-profiles")
      ? SettingsBackupResidentProfileSchema.array().max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog).parse(payload("resident-profiles"))
      : null,
  };
}

/** Add current-state config merges only after the pure migration boundary has completed. */
export function stageSettingsBackupSnapshot(
  snapshot: SettingsBackupEnvelopeV1,
): StagedSettingsBackup {
  const migrated = migrateSettingsBackupSnapshot(snapshot);
  const rawSettings = new Map<SettingsBackupDomainId, unknown>(
    snapshot.domains.map((entry) => [entry.domain, entry.payload]),
  );
  return { ...migrated, config: stageSettingsConfigRestore(migrated.settings, rawSettings) };
}

export interface SettingsRestorePreflightDeps {
  skills(config: SkillsConfig): readonly string[];
  cost(config: CostConfig): void;
}

function bounded(message: string): string {
  return message.slice(0, SETTINGS_BACKUP_LIMITS.errorCharacters);
}

function duplicateValues<T>(
  rows: readonly T[],
  value: (row: T) => string | number | null,
  label: string,
): string[] {
  const seen = new Set<string | number>();
  const out: string[] = [];
  for (const row of rows) {
    const item = value(row);
    if (item === null) continue;
    if (seen.has(item)) out.push(`Duplicate ${label}: ${item}`);
    seen.add(item);
  }
  return out;
}

function keyedDuplicates<T>(
  rows: readonly T[],
  value: (row: T) => string,
  label: string,
): string[] {
  return duplicateValues(rows, value, label);
}

function canonical(value: unknown): string {
  return canonicalSettingsBackupJson(value);
}

function personaContent(value: Persona | SettingsBackupPersona): unknown {
  const {
    id: _id, revision: _revision, archivedAt: _archivedAt, createdAt: _createdAt,
    updatedAt: _updatedAt, builtin: _builtin, repositoryAccessRevision: _accessRevision, ...content
  } = value;
  return { ...content, repositoryAccess: value.repositoryAccess ?? "none" };
}

function actionContent(value: SessionAction | SettingsBackupSessionAction): unknown {
  const {
    id: _id, revision: _revision, archivedAt: _archivedAt, createdAt: _createdAt,
    updatedAt: _updatedAt, builtin: _builtin, ...content
  } = value;
  return content;
}

function commandContent(value: WorkflowCommandView | SettingsBackupWorkflowCommand): unknown {
  const { revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt, ...content } = value;
  return content;
}

function workflowContent(value: WorkflowDefinition | SettingsBackupWorkflowDefinition): unknown {
  const {
    id: _id, draftRevision: _draftRevision, archivedAt: _archivedAt,
    createdAt: _createdAt, updatedAt: _updatedAt, builtin: _builtin, ...content
  } = value;
  return content;
}

/** Compared as stored, so a section only a newer build understands still counts as content. */
function residentContent(value: ResidentProfile | SettingsBackupResidentProfile): unknown {
  const settings = "normalizedName" in value
    ? value.settings
    : storedResidentSettings(value.id, value.revision) ?? value.settings;
  return { name: value.name, settings: JSON.parse(canonicalResidentJson(settings)) as unknown };
}

/**
 * Every live resident that names a Persona must still name a live one after this restore, or it
 * could no longer be launched. A resident without a Persona depends on none. The post-restore
 * residents are the snapshot's live rows, or - for a snapshot that predates the domain - the
 * live residents kept as they are. The post-restore Personas are the built-ins plus the
 * snapshot's live operator Personas: restore archives operator Personas it does not name.
 */
function residentPersonaBlockers(
  staged: StagedSettingsBackup,
  builtinPersonaIds: ReadonlySet<string>,
): string[] {
  const livePersonas = new Set([
    ...builtinPersonaIds,
    ...staged.personas.filter((row) => row.archivedAt === null).map((row) => row.id),
  ]);
  const residents = staged.residentProfiles === null
    ? listAllResidentProfiles().filter((row) => row.archivedAt === null)
      .map((row) => ({ name: row.name, personaId: row.settings.persona.personaId }))
    : staged.residentProfiles.filter((row) => row.archivedAt === null)
      .map((row) => ({ name: row.name, personaId: ResidentProfileRevisionSchema.parse(row.settings).persona.personaId }));
  return residents
    .filter((row) => row.personaId !== "" && !livePersonas.has(row.personaId))
    .map((row) =>
      `Resident profile ${row.name} uses Persona ${row.personaId}, which would not be live after this restore`);
}

/** Blockers and preview counts for the resident catalog, or zeros when the snapshot predates it. */
function residentProfileRestore(staged: StagedSettingsBackup): {
  blockers: string[];
  changes: SettingsRestorePreview["residentProfiles"];
} {
  if (staged.residentProfiles === null) {
    return { blockers: [], changes: { added: 0, changed: 0, archived: 0, reactivated: 0 } };
  }
  const blockers = [
    ...keyedDuplicates(staged.residentProfiles, (row) => row.id, "resident profile id"),
    ...keyedDuplicates(
      staged.residentProfiles.filter((row) => row.archivedAt === null),
      (row) => normalizeResidentName(row.name),
      "live resident profile name",
    ),
  ];
  // The live catalog is bounded so the SSE snapshot and the page can hold all of it; a restore
  // must not write past that bound and leave profiles nothing can show. Restore archives every
  // live profile the snapshot omits, so the snapshot's live rows ARE the post-restore catalog.
  const live = staged.residentProfiles.filter((row) => row.archivedAt === null).length;
  if (live > RESIDENT_LIMITS.liveProfiles) {
    blockers.push(
      `Snapshot holds ${live} live resident profiles; at most ${RESIDENT_LIMITS.liveProfiles} are allowed`,
    );
  }
  for (const row of staged.residentProfiles) {
    // Built-ins are app data and never captured; a snapshot naming one was not written by capture.
    if (isBuiltinResidentProfileId(row.id)) {
      blockers.push(`Resident profile ${row.id} belongs to a built-in`);
    }
    if (row.normalizedName !== normalizeResidentName(row.name)) {
      blockers.push(`Resident profile ${row.id} has a normalized name that does not match its name`);
    }
  }
  return {
    blockers,
    changes: catalogChanges(listAllResidentProfiles(), staged.residentProfiles, residentContent),
  };
}

function catalogChanges<
  Current extends { id: string; archivedAt: number | null },
  Staged extends { id: string; archivedAt: number | null },
>(
  current: readonly Current[],
  staged: readonly Staged[],
  content: (value: Current | Staged) => unknown,
): SettingsRestorePreview["personas"] {
  const currentById = new Map(current.map((row) => [row.id, row]));
  const stagedIds = new Set(staged.map((row) => row.id));
  let added = 0;
  let changed = 0;
  let archived = 0;
  let reactivated = 0;
  for (const row of staged) {
    const before = currentById.get(row.id);
    if (!before) {
      added += 1;
      continue;
    }
    if (canonical(content(before)) !== canonical(content(row))) changed += 1;
    if (before.archivedAt === null && row.archivedAt !== null) archived += 1;
    if (before.archivedAt !== null && row.archivedAt === null) reactivated += 1;
  }
  for (const row of current) {
    if (!stagedIds.has(row.id) && row.archivedAt === null) archived += 1;
  }
  return { added, changed, archived, reactivated };
}

function identityBlockers<T extends { id: string; normalizedName: string }>(
  kind: string,
  staged: readonly T[],
  currentOperators: readonly T[],
  builtins: readonly T[],
  nameKey: (row: T) => string = (row) => row.normalizedName,
): string[] {
  const out = [
    ...keyedDuplicates(staged, (row) => row.id, `${kind} id`),
    ...keyedDuplicates(staged, nameKey, `${kind} normalized name`),
  ];
  const currentById = new Map(currentOperators.map((row) => [row.id, row]));
  const currentByName = new Map(currentOperators.map((row) => [nameKey(row), row]));
  const builtinById = new Map(builtins.map((row) => [row.id, row]));
  const builtinByName = new Map(builtins.map((row) => [nameKey(row), row]));
  for (const row of staged) {
    if (builtinById.has(row.id)) out.push(`${kind} id ${row.id} belongs to a built-in`);
    const key = nameKey(row);
    const currentNamed = currentByName.get(key);
    if (currentNamed && currentNamed.id !== row.id) {
      out.push(`${kind} name ${row.normalizedName} belongs to current id ${currentNamed.id}`);
    }
    const builtinNamed = builtinByName.get(key);
    const currentSameId = currentById.get(row.id);
    const sameLegacyIdentity = currentSameId !== undefined && nameKey(currentSameId) === key;
    if (builtinNamed && !sameLegacyIdentity) {
      out.push(`${kind} name ${row.normalizedName} belongs to a built-in`);
    }
  }
  return out;
}

function configValue<T>(staged: StagedSettingsBackup, domain: SettingsBackupDomainId): T {
  const entry = staged.config.find((item) => item.domain === domain);
  if (!entry) throw new TypeError(`Snapshot is missing merged config ${domain}`);
  return entry.mergedValue as T;
}

/** Validate the complete staged catalog and compute the deliberately redacted preview. */
export function preflightSettingsRestore(
  store: WorkflowStore,
  staged: StagedSettingsBackup,
  deps: SettingsRestorePreflightDeps,
): SettingsRestorePreview {
  const blockers: string[] = [];
  const currentPersonas = store.personaCatalog();
  const currentActions = store.sessionActionCatalog();
  const currentWorkflows = store.workflowCatalog();
  const builtinPersonas = currentPersonas.filter((row) => row.builtin);
  const builtinActions = currentActions.filter((row) => row.builtin);
  const builtinWorkflows = currentWorkflows.filter((row) => row.builtin);
  const builtinPersonaIds = new Set(builtinPersonas.map((row) => row.id));
  const builtinActionIds = new Set(builtinActions.map((row) => row.id));
  const builtinWorkflowIds = new Set(builtinWorkflows.map((row) => row.id));
  const operatorPersonas = currentPersonas.filter(
    (row) => !row.builtin && !builtinPersonaIds.has(row.id),
  );
  const operatorActions = currentActions.filter(
    (row) => !row.builtin && !builtinActionIds.has(row.id),
  );
  const operatorWorkflows = currentWorkflows.filter(
    (row) => !row.builtin && !builtinWorkflowIds.has(row.id),
  );

  blockers.push(...identityBlockers(
    "Persona",
    staged.personas,
    operatorPersonas as SettingsBackupPersona[],
    builtinPersonas as SettingsBackupPersona[],
  ));
  blockers.push(...identityBlockers(
    "Session Action",
    staged.sessionActions,
    operatorActions as SettingsBackupSessionAction[],
    builtinActions as SettingsBackupSessionAction[],
  ));
  blockers.push(...identityBlockers(
    "workflow",
    staged.workflows,
    operatorWorkflows as SettingsBackupWorkflowDefinition[],
    builtinWorkflows as SettingsBackupWorkflowDefinition[],
    (row) => `${workflowEngineOf(row)}\0${row.normalizedName}`,
  ));
  const currentOperatorWorkflowById = new Map(operatorWorkflows.map((row) => [row.id, row]));
  for (const row of staged.workflows) {
    const existing = currentOperatorWorkflowById.get(row.id);
    if (existing && workflowEngineOf(existing) !== workflowEngineOf(row)) {
      blockers.push(
        `workflow id ${row.id} belongs to engine ${workflowEngineOf(existing)}, not ${workflowEngineOf(row)}`,
      );
    }
  }

  blockers.push(...keyedDuplicates(staged.workflowCommands, (row) => row.slot, "Command slot"));
  for (const slot of ["coderabbit", "inspector"] as const) {
    if (!staged.workflowCommands.some((row) => row.slot === slot)) {
      staged.workflowCommands.push(emptyWorkflowCommandView(slot));
    }
  }
  const expectedSlots = new Set<string>(WORKFLOW_CHECK_SLOTS);
  for (const command of staged.workflowCommands) {
    expectedSlots.delete(command.slot);
    blockers.push(...keyedDuplicates(
      command.overrides,
      (row) => row.repoRoot,
      `${command.slot} Command override`,
    ));
  }
  if (expectedSlots.size > 0) blockers.push(`Snapshot is missing Command slots: ${[...expectedSlots].join(", ")}`);

  blockers.push(
    ...keyedDuplicates(staged.workflowVersions, (row) => row.id, "workflow version id"),
    ...keyedDuplicates(
      staged.workflowVersions,
      (row) => `${row.workflowId}\0${row.version}`,
      "workflow version number",
    ),
    ...keyedDuplicates(
      staged.workflowVersions,
      (row) => `${row.workflowId}\0${row.sourceDraftRevision}\0${workflowGraphFingerprint(row.graph)}`,
      "workflow source draft revision",
    ),
    ...keyedDuplicates(
      staged.workflows.filter((row) => row.currentVersionId !== null),
      (row) => row.currentVersionId ?? "",
      "workflow current-version pointer",
    ),
  );

  const stagedWorkflowById = new Map(staged.workflows.map((row) => [row.id, row]));
  const stagedVersionById = new Map(staged.workflowVersions.map((row) => [row.id, row]));
  const stagedPersonas = [
    ...staged.personas,
    ...builtinPersonas,
  ];
  const stagedActions = [
    ...staged.sessionActions,
    ...builtinActions,
  ];
  for (const workflow of staged.workflows) {
    const validation = store.validateDraft(workflow, {
      personas: stagedPersonas,
      sessionActions: stagedActions,
    });
    for (const diagnostic of validation.diagnostics.filter((item) => item.severity === "error")) {
      blockers.push(`Workflow ${workflow.id} draft is invalid: ${diagnostic.message}`);
    }
    if (workflow.currentVersionId !== null) {
      const version = stagedVersionById.get(workflow.currentVersionId);
      if (!version || version.workflowId !== workflow.id) {
        blockers.push(`Workflow ${workflow.id} current version does not resolve inside the snapshot`);
      }
    }
  }
  for (const version of staged.workflowVersions) {
    if (!stagedWorkflowById.has(version.workflowId)) {
      blockers.push(`Workflow version ${version.id} has no staged definition`);
    }
  }

  const currentVersions = operatorWorkflows.flatMap((workflow) => store.listWorkflowVersions(workflow.id));
  const byVersionId = new Map(currentVersions.map((row) => [row.id, row]));
  const byNumber = new Map(currentVersions.map((row) => [`${row.workflowId}\0${row.version}`, row]));
  const byDraft = new Map(currentVersions.map((row) => [
    `${row.workflowId}\0${row.sourceDraftRevision}\0${workflowGraphFingerprint(row.graph)}`,
    row,
  ]));
  let inserted = 0;
  let retained = 0;
  for (const version of staged.workflowVersions) {
    const sameId = store.getWorkflowVersionById(version.id);
    if (sameId) {
      retained += 1;
      if (canonical(sameId) !== canonical(version)) {
        blockers.push(`Workflow version id ${version.id} has different immutable bytes`);
      }
    } else {
      inserted += 1;
    }
    const sameNumber = byNumber.get(`${version.workflowId}\0${version.version}`);
    if (sameNumber && sameNumber.id !== version.id) {
      blockers.push(`Workflow ${version.workflowId} version ${version.version} belongs to ${sameNumber.id}`);
    }
    const sameDraft = byDraft.get(`${version.workflowId}\0${version.sourceDraftRevision}\0${workflowGraphFingerprint(version.graph)}`);
    if (sameDraft && sameDraft.id !== version.id) {
      blockers.push(
        `Workflow ${version.workflowId} source revision ${version.sourceDraftRevision} belongs to ${sameDraft.id}`,
      );
    }
    const idRow = byVersionId.get(version.id);
    if (idRow && canonical(idRow) !== canonical(version)) {
      blockers.push(`Workflow version ${version.id} conflicts with current history`);
    }
  }

  const policy = configValue<WorkflowPolicy>(staged, "workflow-policy");
  for (const kind of HARNESS_LAUNCHED_TASK_KINDS) {
    const workflowId = policy.kindWorkflowDefaults[kind];
    if (!workflowId) continue;
    const selected = stagedWorkflowById.get(workflowId)
      ?? currentWorkflows.find((row) => row.builtin && row.id === workflowId);
    if (!selected || selected.archivedAt !== null || selected.currentVersionId === null) {
      blockers.push(
        `Default workflow ${workflowId} for ${TASK_KIND_INFO[kind].label} is not a live published staged workflow`,
      );
    }
  }

  try {
    blockers.push(...deps.skills(configValue<SkillsConfig>(staged, "skills")));
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error));
  }
  try {
    deps.cost(configValue<CostConfig>(staged, "cost"));
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error));
  }

  const currentCommands = store.workflowCommandCatalog();
  const commandBySlot = new Map(currentCommands.map((row) => [row.slot, row]));
  const workflowCommandsChanged = staged.workflowCommands.filter((row) => {
    const current = commandBySlot.get(row.slot);
    return !current || canonical(commandContent(current)) !== canonical(commandContent(row));
  }).length;
  const residents = residentProfileRestore(staged);
  blockers.push(...residents.blockers);
  blockers.push(...residentPersonaBlockers(staged, builtinPersonaIds));
  const changedDomains = staged.config.filter((item) => item.changed).map((item) => item.domain);
  const externalEffects = ["skills", "cost"] as const;

  return SettingsRestorePreviewSchema.parse({
    snapshotId: staged.snapshot.id,
    digest: staged.snapshot.digest,
    settingsDomains: changedDomains.sort(),
    personas: catalogChanges(operatorPersonas, staged.personas, personaContent),
    sessionActions: catalogChanges(operatorActions, staged.sessionActions, actionContent),
    workflowCommandsChanged,
    workflows: catalogChanges(operatorWorkflows, staged.workflows, workflowContent),
    workflowVersions: { inserted, retained },
    residentProfiles: residents.changes,
    externalEffects,
    exclusions: [
      "Tasks, sessions, schedules, worktrees, and goals remain current",
      "Bindings, runs, attempts, reviews, usage, leases, projections, and ledgers remain current",
      "Built-in catalogs and credentials come from the installed application and environment",
    ],
    warnings: [],
    blockers: [...new Set(blockers.map(bounded))].slice(0, SETTINGS_BACKUP_LIMITS.previewItems),
  });
}
