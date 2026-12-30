import { DEFAULT_LOCAL_INSPECTOR_SEVERITY, INSPECTOR_SEVERITIES } from "@shared/inspector-review.ts";
import { PERSONA_REPOSITORY_ACCESS_MODES } from "@shared/workflow.ts";
import { z } from "zod";
import { LLM_RUNNER_IDS } from "@shared/llm.ts";
import {
  CodeRabbitCommandSchema,
  PersonaGuidanceSchema,
  PersonaProvenanceSchema,
  PublishedWorkflowGraphSchema,
  SessionActionCompletionSchema,
  SessionActionPromptSchema,
  SessionActionSkillIdSchema,
  WorkflowBindingDefaultsSchema,
  WorkflowCommandArgvSchema,
  WorkflowCommandOverrideSchema,
  WorkflowCompletionPolicySchema,
  WorkflowDraftGraphSchema,
  WorkflowEvidenceReadinessPolicySchema,
  WorkflowPublishedBySchema,
  WorkflowResumptionPolicySchema,
} from "@shared/protocol.ts";
import {
  SETTINGS_BACKUP_LIMITS,
  SettingsBackupCountsSchema,
} from "@shared/settings-backups.ts";
import type { SettingsBackupDomainId } from "@shared/settings-backup-domains.ts";
import { THINKING_LEVELS } from "@shared/types.ts";
import { WORKFLOW_CHECK_SLOTS, WORKFLOW_ENGINES, WORKFLOW_LIMITS } from "@shared/workflow.ts";
import { boundedRecord } from "@shared/zod-shapes.ts";
import { RESIDENT_LIMITS, ResidentProfileRevisionSchema } from "@shared/residents.ts";
import type { WorkflowStore } from "../workflows/store.ts";
import {
  listBackupResidentProfiles,
  normalizeResidentName,
  storedResidentSettings,
} from "../residents/store.ts";

const id = z.string().min(1).max(200);
const name = z.string().min(1).max(200);
const normalizedName = z.string().min(1).max(200);
const description = z.string().max(10_000);
const model = z.string().min(1).max(200);
const timestamp = z.number().int().nonnegative();
const archivedAt = timestamp.nullable();
const catalog = <Schema extends z.ZodTypeAny>(schema: Schema) =>
  z.array(schema).max(SETTINGS_BACKUP_LIMITS.entriesPerCatalog);

export const SettingsBackupPersonaSchema = z.object({
  repositoryAccess: z.enum(PERSONA_REPOSITORY_ACCESS_MODES).optional(),
  repositoryAccessRevision: z.number().int().nonnegative().optional(),
  id,
  name,
  normalizedName,
  description,
  guidanceMarkdown: PersonaGuidanceSchema,
  runner: z.enum(LLM_RUNNER_IDS).nullable(),
  model: model.nullable(),
  // Defaulted, not required: a backup written before Persona effort existed has no key, and
  // it restores as what that Persona ran at - the provider default.
  effort: z.enum(THINKING_LEVELS).nullable().default(null),
  revision: z.number().int().positive(),
  archivedAt,
  createdAt: timestamp,
  updatedAt: timestamp,
  provenance: PersonaProvenanceSchema.nullable(),
  builtin: z.literal(false),
}).strict();

export const SettingsBackupSessionActionSchema = z.object({
  id,
  name,
  normalizedName,
  description,
  promptMarkdown: SessionActionPromptSchema,
  requiredSkillId: SessionActionSkillIdSchema.nullable(),
  completion: SessionActionCompletionSchema,
  revision: z.number().int().positive(),
  archivedAt,
  createdAt: timestamp,
  updatedAt: timestamp,
  builtin: z.literal(false),
}).strict();

export const SettingsBackupWorkflowCommandSchema = z.object({
  inspectorSeverity: z.enum(INSPECTOR_SEVERITIES).optional(),
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  defaultCommand: WorkflowCommandArgvSchema.nullable(),
  overrides: z.array(WorkflowCommandOverrideSchema).max(WORKFLOW_LIMITS.commandOverrides),
  maxRuns: z.number().int().positive(),
  timeoutMs: z.number().int().nullable().default(null),
  onUnavailable: z.enum(["skip", "block"]).default("skip"),
  onBudgetExhausted: z.enum(["skip", "block"]).default("skip"),
  revision: z.number().int().positive(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict().refine((value) => value.slot === "inspector"
  ? value.defaultCommand === null && value.overrides.length === 0 && value.onUnavailable === "block"
  : value.inspectorSeverity === undefined, {
  message: "Invalid Local Inspector tuning",
}).refine((value) => value.slot !== "coderabbit" || value.defaultCommand === null
  || CodeRabbitCommandSchema.safeParse(value.defaultCommand).success, {
  path: ["defaultCommand"], message: "Invalid default CodeRabbit command",
}).transform(value => value.slot === "inspector"
  ? { ...value, inspectorSeverity: value.inspectorSeverity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY }
  : value);

export const SettingsBackupWorkflowDefinitionSchema = z.object({
  id,
  name,
  normalizedName,
  description,
  engine: z.enum(WORKFLOW_ENGINES).default("v1"),
  copiedFrom: id.nullable().default(null),
  draft: WorkflowDraftGraphSchema,
  completionPolicy: WorkflowCompletionPolicySchema,
  resumptionPolicy: WorkflowResumptionPolicySchema,
  evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicySchema.default("off"),
  bindingDefaults: WorkflowBindingDefaultsSchema,
  draftRevision: z.number().int().positive(),
  currentVersionId: id.nullable(),
  archivedAt,
  createdAt: timestamp,
  updatedAt: timestamp,
  builtin: z.literal(false),
}).strict();

export const SettingsBackupWorkflowVersionSchema = z.object({
  id,
  workflowId: id,
  version: z.number().int().positive(),
  sourceDraftRevision: z.number().int().positive(),
  graph: PublishedWorkflowGraphSchema,
  completionPolicy: WorkflowCompletionPolicySchema,
  resumptionPolicy: WorkflowResumptionPolicySchema,
  evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicySchema.default("off"),
  bindingDefaults: WorkflowBindingDefaultsSchema,
  publishedAt: timestamp,
  // Who published it. Optional, so an export taken before attribution existed still restores.
  publishedBy: WorkflowPublishedBySchema.optional(),
}).strict();

/**
 * One resident profile with its CURRENT revision. Earlier revisions stay on this machine:
 * they are what live runs pinned, and a restore writes a new revision rather than replaying
 * history.
 */
export const SettingsBackupResidentProfileSchema = z.object({
  id,
  name,
  normalizedName,
  revision: z.number().int().positive(),
  archivedAt,
  createdAt: timestamp,
  updatedAt: timestamp,
  // The revision as stored, validated against this build's schema but NOT reduced to it: a
  // section or field a newer build wrote travels through the snapshot unchanged.
  settings: boundedRecord(z.string(), z.unknown(), SETTINGS_BACKUP_LIMITS.entriesPerCatalog).superRefine((value, ctx) => {
    const parsed = ResidentProfileRevisionSchema.safeParse(value);
    if (!parsed.success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error.issues[0]?.message ?? "invalid resident settings" });
    }
  }),
}).strict();

export type SettingsBackupPersona = z.infer<typeof SettingsBackupPersonaSchema>;
export type SettingsBackupResidentProfile = z.infer<typeof SettingsBackupResidentProfileSchema>;
export type SettingsBackupSessionAction = z.infer<typeof SettingsBackupSessionActionSchema>;
export type SettingsBackupWorkflowCommand = z.infer<typeof SettingsBackupWorkflowCommandSchema>;
export type SettingsBackupWorkflowDefinition = z.infer<typeof SettingsBackupWorkflowDefinitionSchema>;
export type SettingsBackupWorkflowVersion = z.infer<typeof SettingsBackupWorkflowVersionSchema>;

const SettingsBackupPersonasSchema = catalog(SettingsBackupPersonaSchema);
const SettingsBackupSessionActionsSchema = catalog(SettingsBackupSessionActionSchema);
const SettingsBackupWorkflowCommandsSchema = catalog(SettingsBackupWorkflowCommandSchema);
const SettingsBackupWorkflowDefinitionsSchema = catalog(SettingsBackupWorkflowDefinitionSchema);
const SettingsBackupWorkflowVersionsSchema = catalog(SettingsBackupWorkflowVersionSchema);
const SettingsBackupResidentProfilesSchema = catalog(SettingsBackupResidentProfileSchema);

export interface SettingsCatalogBackupEntry {
  domain: SettingsBackupDomainId;
  version: 1;
  payload: unknown;
}

interface CatalogDescriptor {
  domain: SettingsBackupDomainId;
  version: 1;
  schema: z.ZodTypeAny;
  capture(store: WorkflowStore): unknown;
  /**
   * Added after the first published snapshot format. A snapshot written before it carries no
   * such domain, and that absence means "this snapshot does not describe it": validation
   * accepts it and restore leaves the catalog untouched. Every later catalog sets this.
   */
  optional?: true;
}

export const SETTINGS_BACKUP_CATALOGS = [
  {
    domain: "personas",
    version: 1,
    schema: SettingsBackupPersonasSchema,
    capture: (store: WorkflowStore) => store.listPersonas(true)
      .filter((persona) => !persona.builtin)
      .sort((left, right) => left.id.localeCompare(right.id)),
  },
  {
    domain: "session-actions",
    version: 1,
    schema: SettingsBackupSessionActionsSchema,
    capture: (store: WorkflowStore) => store.listSessionActions(true)
      .filter((action) => !action.builtin)
      .sort((left, right) => left.id.localeCompare(right.id)),
  },
  {
    domain: "workflow-commands",
    version: 1,
    schema: SettingsBackupWorkflowCommandsSchema,
    capture: (store: WorkflowStore) => [...store.workflowCommandCatalog()]
      .sort((left, right) => left.slot.localeCompare(right.slot)),
  },
  {
    domain: "workflow-definitions",
    version: 1,
    schema: SettingsBackupWorkflowDefinitionsSchema,
    capture: (store: WorkflowStore) => store.listWorkflows(true)
      .filter((workflow) => !workflow.builtin)
      .sort((left, right) => left.id.localeCompare(right.id)),
  },
  {
    domain: "workflow-versions",
    version: 1,
    schema: SettingsBackupWorkflowVersionsSchema,
    capture: (store: WorkflowStore) => store.listWorkflows(true)
      .filter((workflow) => !workflow.builtin)
      .flatMap((workflow) => store.listWorkflowVersions(workflow.id))
      .sort((left, right) => left.workflowId.localeCompare(right.workflowId)
        || left.version - right.version
        || left.id.localeCompare(right.id)),
  },
  {
    domain: "resident-profiles",
    version: 1,
    schema: SettingsBackupResidentProfilesSchema,
    optional: true,
    // Resident profiles live in their own tables on the same connection, so the capture reads
    // them directly rather than through the Library store it is handed. Bounded: every live
    // profile, then the most recently archived (see the store function and docs/residents.md).
    capture: () => listBackupResidentProfiles(RESIDENT_LIMITS.archivedInSnapshot).map((profile) => ({
      id: profile.id,
      name: profile.name,
      normalizedName: normalizeResidentName(profile.name),
      revision: profile.revision,
      archivedAt: profile.archivedAt,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      settings: storedResidentSettings(profile.id, profile.revision) ?? profile.settings,
    })),
  },
] as const satisfies readonly CatalogDescriptor[];

/** Whether a snapshot may omit this catalog domain. */
export function settingsCatalogIsOptional(domain: SettingsBackupDomainId): boolean {
  const descriptor: CatalogDescriptor | undefined =
    SETTINGS_BACKUP_CATALOGS.find((candidate) => candidate.domain === domain);
  return descriptor?.optional === true;
}

export function parseSettingsCatalogPayload(
  domain: SettingsBackupDomainId,
  value: unknown,
): unknown {
  const descriptor = SETTINGS_BACKUP_CATALOGS.find((candidate) => candidate.domain === domain);
  if (!descriptor) throw new TypeError(`No settings backup catalog for ${domain}`);
  return descriptor.schema.parse(value);
}

export function captureSettingsCatalogs(store: WorkflowStore): SettingsCatalogBackupEntry[] {
  return SETTINGS_BACKUP_CATALOGS.map((descriptor) => ({
    domain: descriptor.domain,
    version: descriptor.version,
    payload: descriptor.schema.parse(descriptor.capture(store)),
  }));
}

type SettingsBackupCounts = z.infer<typeof SettingsBackupCountsSchema>;

export function settingsCatalogCounts(entries: readonly SettingsCatalogBackupEntry[]): SettingsBackupCounts {
  const count = (domain: SettingsBackupDomainId): number => {
    const payload = entries.find((entry) => entry.domain === domain)?.payload;
    return Array.isArray(payload) ? payload.length : 0;
  };
  const present = (domain: SettingsBackupDomainId): boolean =>
    entries.some((entry) => entry.domain === domain);
  return {
    personas: count("personas"),
    sessionActions: count("session-actions"),
    workflowCommands: count("workflow-commands"),
    workflowDefinitions: count("workflow-definitions"),
    workflowVersions: count("workflow-versions"),
    ...(present("resident-profiles") ? { residentProfiles: count("resident-profiles") } : {}),
  };
}
