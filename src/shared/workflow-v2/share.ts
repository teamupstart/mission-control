import { z } from "zod";
import { ModelIdSchema } from "../model-id.ts";
import {
  CreatePersonaSchema, CreateSessionActionSchema, CreateWorkflowSchema, PersonaGuidanceSchema,
  SessionActionPromptSchema, SessionActionSkillIdSchema, WorkflowJudgeRepairPolicySchema, WorkflowPointSchema,
} from "../protocol.ts";
import {
  PERSONA_REPOSITORY_ACCESS_MODES, WORKFLOW_CHECK_SLOTS, WORKFLOW_DELIVERY_MODES, WORKFLOW_LIMITS, WORKFLOW_SOURCE_PORTS,
  WORKFLOW_TARGET_PORTS, type PersonaRepositoryAccess, type SessionActionCompletion, type WorkflowSummary,
} from "../workflow.ts";
import type { V2MemberKind } from "./lists.ts";

// A V2 workflow as one JSON file (docs/workflows-v2.md, "Share a workflow as a file").
//
// The file holds the full text of everything the workflow uses, and nothing about the machine it
// came from. Every object is strict: a field this build doesn't know refuses the file, so nothing
// in it can go unseen.

export const WORKFLOW_SHARE_FORMAT = "mission-control-workflow";
export const WORKFLOW_SHARE_VERSION = 1;

/** Each Persona or Session Action has at least one step, so a file never holds more than this. */
const ITEMS = WORKFLOW_LIMITS.graphNodes;

const IdSchema = z.string().min(1).max(200);
/** Compared, never trusted: a wrong one says the file was edited. */
const HashSchema = z.string().max(64);
/** Plain text, because a provider or an effort this build doesn't know is cleared, not refused. */
const ChoiceSchema = z.string().min(1).max(60);
const PositionSchema = WorkflowPointSchema.strict().optional();

const ShareNodeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: IdSchema, kind: z.literal("session"), position: PositionSchema }),
  z.strictObject({
    id: IdSchema,
    kind: z.literal("persona"),
    /** A key in `personas`. */
    personaId: IdSchema,
    position: PositionSchema,
    executionOverride: z.strictObject({ runner: ChoiceSchema, model: ModelIdSchema, effort: ChoiceSchema.optional() }).optional(),
    recheckAfterRepair: z.boolean().optional(),
  }),
  z.strictObject({ id: IdSchema, kind: z.literal("all_pass"), position: PositionSchema }),
  z.strictObject({ id: IdSchema, kind: z.literal("check"), slot: z.enum(WORKFLOW_CHECK_SLOTS), position: PositionSchema }),
  z.strictObject({
    id: IdSchema,
    kind: z.literal("session_action"),
    /** A key in `sessionActions`. */
    sessionActionId: IdSchema,
    position: PositionSchema,
  }),
  z.strictObject({ id: IdSchema, kind: z.literal("end"), outcome: z.string().min(1).max(200), position: PositionSchema }),
]);

const ShareEdgeSchema = z.strictObject({
  id: IdSchema,
  source: IdSchema,
  sourcePort: z.enum(WORKFLOW_SOURCE_PORTS),
  target: IdSchema,
  targetPort: z.enum(WORKFLOW_TARGET_PORTS),
});

const SharePersonaSchema = z.strictObject({
  key: IdSchema,
  sha256: HashSchema,
  /** The built-in this was, as a hint for which of two equal ones to reuse. */
  builtinId: IdSchema.nullable(),
  name: CreatePersonaSchema.shape.name,
  description: z.string().max(WORKFLOW_LIMITS.personaDescription),
  guidanceMarkdown: PersonaGuidanceSchema,
  runner: ChoiceSchema.nullable(),
  model: ModelIdSchema.nullable(),
  effort: ChoiceSchema.nullable(),
  /** What it asks for. Importing it never gives this by itself. */
  requests: z.strictObject({ repositoryAccess: z.enum(PERSONA_REPOSITORY_ACCESS_MODES) }),
});
export type SharePersona = z.infer<typeof SharePersonaSchema>;

const ShareSessionActionSchema = z.strictObject({
  key: IdSchema,
  sha256: HashSchema,
  builtinId: IdSchema.nullable(),
  name: CreateSessionActionSchema.shape.name,
  description: z.string().max(WORKFLOW_LIMITS.sessionActionDescription),
  promptMarkdown: SessionActionPromptSchema,
  requiredSkillId: SessionActionSkillIdSchema.nullable(),
  completion: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("session_turn") }),
    z.strictObject({ kind: z.literal("pull_request") }),
    z.strictObject({ kind: z.literal("repo_commit") }),
  ]),
});
export type ShareSessionAction = z.infer<typeof ShareSessionActionSchema>;

const WorkflowShareSchema = z.strictObject({
  format: z.literal(WORKFLOW_SHARE_FORMAT),
  formatVersion: z.literal(WORKFLOW_SHARE_VERSION),
  exportedAt: z.string().max(40),
  appVersion: z.string().max(60),
  workflow: z.strictObject({
    engine: z.literal("v2"),
    name: CreateWorkflowSchema.shape.name,
    description: z.string().max(WORKFLOW_LIMITS.personaDescription),
    graph: z.strictObject({
      nodes: z.array(ShareNodeSchema).max(WORKFLOW_LIMITS.graphNodes),
      edges: z.array(ShareEdgeSchema).max(WORKFLOW_LIMITS.graphEdges),
    }),
    settings: z.strictObject({
      start: z.enum(["automatic", "manual"]),
      delivery: z.enum(WORKFLOW_DELIVERY_MODES),
      maxRepairRounds: WorkflowJudgeRepairPolicySchema.shape.maxRounds,
      judgeLimit: z.strictObject({
        rounds: WorkflowJudgeRepairPolicySchema.shape.maxRounds,
        // oxlint-disable-next-line unicorn/no-thenable -- the file format's own name, and never a function
        then: WorkflowJudgeRepairPolicySchema.shape.exhaustion,
      }),
    }),
  }),
  personas: z.array(SharePersonaSchema).max(ITEMS),
  sessionActions: z.array(ShareSessionActionSchema).max(ITEMS),
  sha256: HashSchema,
}).superRefine((file, ctx) => {
  const { nodes } = file.workflow.graph;
  const lists = [
    ["Persona", file.personas.map((item) => item.key), nodes.flatMap((node) => (node.kind === "persona" ? [node.personaId] : []))],
    ["Session Action", file.sessionActions.map((item) => item.key), nodes.flatMap((node) => (node.kind === "session_action" ? [node.sessionActionId] : []))],
  ] as const;
  const refuse = (message: string): void => ctx.addIssue({ code: "custom", message });
  for (const [what, keys, used] of lists) {
    if (new Set(keys).size !== keys.length) refuse(`Two ${what}s in this file have the same key.`);
    const missing = used.find((key) => !keys.includes(key));
    if (missing !== undefined) refuse(`A step uses the ${what} “${clip(missing)}”, which isn't in this file.`);
    const unused = keys.find((key) => !used.includes(key));
    if (unused !== undefined) refuse(`This file has a ${what}, “${clip(unused)}”, that no step uses.`);
  }
});
export type WorkflowShare = z.infer<typeof WorkflowShareSchema>;

export type ShareRefusalCode =
  | "workflow_file_unknown" | "workflow_file_newer" | "workflow_file_v1" | "workflow_file_invalid";
export interface ShareRefusal { code: ShareRefusalCode; message: string }

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Text from a file, short enough and plain enough to put in a sentence. */
function clip(value: unknown): string {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? "nothing").replace(/[\p{Cc}\p{Cf}]/gu, " ");
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** Whether this is a file to read at all, before anything in it is looked at. */
export function shareHeaderProblem(raw: unknown): ShareRefusal | null {
  const file = asRecord(raw);
  if (file?.format !== WORKFLOW_SHARE_FORMAT) {
    return file?.kind === "workflow_version" && "schemaVersion" in file
      ? {
        code: "workflow_file_v1",
        message: "This is a version downloaded from Version history, as V1 workflows are saved. Only a file from Export on a V2 workflow can be imported.",
      }
      : { code: "workflow_file_unknown", message: "This isn't a workflow file from Mission Control." };
  }
  const version = file.formatVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    return { code: "workflow_file_unknown", message: "This workflow file doesn't say which format it is in, so it can't be read." };
  }
  if (version > WORKFLOW_SHARE_VERSION) {
    return { code: "workflow_file_newer", message: "This file is from a newer Mission Control. Update this one, then import it again." };
  }
  return asRecord(file.workflow)?.engine === "v1"
    ? { code: "workflow_file_v1", message: "This file holds a V1 workflow. Only V2 workflows can be imported." }
    : null;
}

/** Read a file whose header is fine. What can't be read is named. */
export function readShare(raw: unknown): { ok: true; share: WorkflowShare } | { ok: false; refusal: ShareRefusal } {
  const parsed = WorkflowShareSchema.safeParse(raw);
  if (parsed.success) return { ok: true, share: parsed.data };
  return { ok: false, refusal: { code: "workflow_file_invalid", message: issueSentence(raw, parsed.error.issues[0]!) } };
}

function issueSentence(raw: unknown, issue: z.core.$ZodIssue): string {
  if (issue.code === "custom") return issue.message;
  const where = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    return `This file has a field this Mission Control doesn't know: “${clip(issue.keys[0])}”${where ? ` in ${where}` : ""}. Nothing was imported.`;
  }
  const value = issue.path.reduce<unknown>((at, key) => (at as Record<PropertyKey, unknown> | null | undefined)?.[key], raw);
  if (issue.code === "invalid_union" && issue.path.at(-1) === "kind") {
    return issue.path.includes("nodes")
      ? `This file has a step of a type this Mission Control doesn't know: “${clip(value)}”. Nothing was imported.`
      : `A Session Action in this file ends in a way this Mission Control doesn't know: “${clip(value)}”. Nothing was imported.`;
  }
  if (issue.path.at(-1) === "slot") {
    return `This file uses a Command slot this Mission Control doesn't have: “${clip(value)}”. Nothing was imported.`;
  }
  return `This file can't be imported. ${where}: ${issue.message}`;
}

// What counts as "the same" (section 8 of the plan): the instructions and settings. A name, a
// description and file access are not part of it.

export const personaContent = (
  { guidanceMarkdown, runner, model, effort }: { guidanceMarkdown: string; runner: string | null; model: string | null; effort: string | null },
) => ({ guidanceMarkdown, runner, model, effort });

export const sessionActionContent = (
  { promptMarkdown, requiredSkillId, completion }: { promptMarkdown: string; requiredSkillId: string | null; completion: SessionActionCompletion },
) => ({ promptMarkdown, requiredSkillId, completion: { kind: completion.kind } });

/** A file name from a workflow's name, on every system. */
export const workflowFileSlug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workflow";

export const shareFileName = (name: string): string => `${workflowFileSlug(name)}.workflow.json`;

// The preview. Everything a person needs to decide, since nothing is shown again before it is saved.

export type ShareWarningCode =
  | "edited" | "provider_cleared" | "model_cleared" | "effort_cleared" | "renamed" | "builtin_differs"
  | "skill_missing" | "command_missing" | "live_delivery";
export interface ShareWarning { code: ShareWarningCode; message: string }

export type ShareDecision =
  | { kind: "create" }
  /** Yours stays as it is, name included. */
  | { kind: "reuse"; id: string; builtin: boolean };

interface SharePreviewItem {
  key: string;
  /** What it will be called here, or what yours is called. */
  name: string;
  /** What the file calls it. */
  fileName: string;
  description: string;
  decision: ShareDecision;
}

export interface SharePersonaPreview extends SharePreviewItem {
  guidanceMarkdown: string;
  runner: string | null;
  model: string | null;
  effort: string | null;
  /** The file asks for it to read files. */
  asksForFiles: boolean;
  /**
   * `offered`: a box decides. `off`: a new Persona that doesn't ask, or can't be given it here.
   * Otherwise, what the reused one has already.
   */
  files: "offered" | "off" | PersonaRepositoryAccess;
}

export interface ShareSessionActionPreview extends SharePreviewItem {
  promptMarkdown: string;
  requiredSkillId: string | null;
  completion: SessionActionCompletion;
}

export interface ShareStageMember {
  kind: V2MemberKind;
  name: string;
  /** The provider and model this judge has in this workflow only. */
  override?: { runner: string; model: string; effort?: string };
  recheckAfterRepair?: true;
}

export interface WorkflowSharePreview {
  /** Names this exact plan. Confirming another one shows the new preview instead. */
  fingerprint: string;
  exportedAt: string;
  appVersion: string;
  name: string;
  fileName: string;
  description: string;
  settings: WorkflowShare["workflow"]["settings"];
  stages: ShareStageMember[][];
  personas: SharePersonaPreview[];
  sessionActions: ShareSessionActionPreview[];
  warnings: ShareWarning[];
  /** Why it can't be imported. Empty when it can. */
  problems: string[];
}

export interface WorkflowImported {
  summary: WorkflowSummary;
  created: { personas: number; sessionActions: number };
}

export const PreviewWorkflowImportSchema = z.strictObject({ file: z.unknown() });
export const ImportWorkflowSchema = z.strictObject({
  file: z.unknown(),
  fingerprint: z.string().min(1).max(64),
  /** The Personas whose box is ticked, by their key in the file. */
  allowFiles: z.array(IdSchema).max(ITEMS),
});
export type ImportWorkflow = z.infer<typeof ImportWorkflowSchema>;
