// Overrides on a system resident's shipped defaults (C5 in `docs/plans/copilot/phased-plan.md`).
//
// A system resident is an editable built-in: the build ships its defaults, the operator's
// overrides sit on top, an upgrade refreshes the defaults, and Reset to defaults removes the
// overrides. The overrides are stored per FIELD, never per section, so a field the operator never
// touched keeps following the shipped default, including a new default model, effort or fallback
// that a later release ships.
//
// Browser-safe and free of `node:` imports: the daemon validates and merges with these, and the
// Residents page computes an edit's overrides and marks overridden fields with the same code.

import { z } from "zod";
import {
  ResidentExecutionSectionSchema,
  ResidentIdentitySectionSchema,
  ResidentInstructionsSectionSchema,
  ResidentLoopSectionSchema,
  ResidentMcpSectionSchema,
  ResidentProfileRevisionSchema,
  canonicalResidentJson,
  type ResidentProfileRevision,
} from "./residents.ts";
import { ResidentScheduleSectionSchema } from "./resident-schedule.ts";
import { CopilotSettingsOverrideSchema, type CopilotSettingsOverride } from "./copilot.ts";

/**
 * The sections an override may touch, and in each the fields it may state. Persona, workspace,
 * board and authority are absent: the persona and the digest stay read-only (R3.3), and a system
 * resident's workspace, board presence and authority are the daemon's.
 *
 * The loop omits its prompt and its delay bounds, so the once-a-day clamp the shipped defaults set
 * holds whatever is overridden. Later phases add keys here; they never add a table.
 */
export const RESIDENT_OVERRIDE_FIELDS = {
  identity: ["name", "referenceName", "voice"],
  instructions: ["markdown"],
  // Every execution field, read from the section schema: a field added there later (a fallback)
  // is overridable with no change here.
  execution: Object.keys(ResidentExecutionSectionSchema.shape),
  loop: ["enabled", "delaySeconds", "iterationCap", "spendCapUsd", "contextThreshold", "compactionFocus"],
  schedule: Object.keys(ResidentScheduleSectionSchema.shape),
  mcp: Object.keys(ResidentMcpSectionSchema.shape),
} as const satisfies Record<string, readonly string[]>;

export type ResidentOverrideSectionId = keyof typeof RESIDENT_OVERRIDE_FIELDS;
export const RESIDENT_OVERRIDE_SECTION_IDS = Object.keys(RESIDENT_OVERRIDE_FIELDS) as ResidentOverrideSectionId[];

/** A schema's own field, without the default it would fill in: an override states only edits. */
function withoutDefault(field: z.ZodType): z.ZodType {
  let current: z.ZodType = field;
  while (current instanceof z.ZodDefault || current instanceof z.ZodPrefault) current = current.unwrap() as z.ZodType;
  return current;
}

/** One section's override: the listed fields of `shape`, each optional and with no default. */
function sectionOverride(shape: Record<string, z.ZodType>, fields: readonly string[]) {
  return z.object(Object.fromEntries(fields.map((key) => [key, withoutDefault(shape[key]!).optional()]))).strict();
}

type Section<K extends keyof ResidentProfileRevision> = ResidentProfileRevision[K];

/** What an override may state. Every field optional; a section absent or empty overrides nothing. */
export interface ResidentProfileOverrides {
  identity?: Partial<Pick<Section<"identity">, "name" | "referenceName" | "voice">>;
  instructions?: Partial<Section<"instructions">>;
  execution?: Partial<Section<"execution">>;
  loop?: Partial<Pick<Section<"loop">, (typeof RESIDENT_OVERRIDE_FIELDS.loop)[number]>>;
  schedule?: Partial<Section<"schedule">>;
  mcp?: Partial<Section<"mcp">>;
  // Copilot's own settings (Phase 4). Not revision sections: the daemon reads them where they
  // apply (the tip engine, the loop's wake time, the teaching level), so a change to one never
  // writes a profile revision and never restarts Copilot.
  tips?: CopilotSettingsOverride["tips"];
  dailyWake?: CopilotSettingsOverride["dailyWake"];
  teachingLevel?: CopilotSettingsOverride["teachingLevel"];
}

/** The override keys that are Copilot's own settings rather than revision sections (C5, Phase 4). */
export const COPILOT_SETTINGS_OVERRIDE_KEYS = ["tips", "dailyWake", "teachingLevel"] as const satisfies readonly (keyof CopilotSettingsOverride)[];

/** The Copilot settings an override states, and nothing else. */
export function copilotSettingsOverride(overrides: ResidentProfileOverrides | null | undefined): CopilotSettingsOverride {
  const out: CopilotSettingsOverride = {};
  if (overrides?.tips !== undefined) out.tips = overrides.tips;
  if (overrides?.dailyWake !== undefined) out.dailyWake = overrides.dailyWake;
  if (overrides?.teachingLevel !== undefined) out.teachingLevel = overrides.teachingLevel;
  return out;
}

/** The stored value of `resident_profile_overrides.overrides_json`, and the PUT body's `overrides`. */
export const ResidentProfileOverridesSchema = z.object({
  identity: sectionOverride(ResidentIdentitySectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.identity).optional(),
  instructions: sectionOverride(ResidentInstructionsSectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.instructions).optional(),
  execution: sectionOverride(ResidentExecutionSectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.execution).optional(),
  loop: sectionOverride(ResidentLoopSectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.loop).optional(),
  schedule: sectionOverride(ResidentScheduleSectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.schedule).optional(),
  mcp: sectionOverride(ResidentMcpSectionSchema.shape, RESIDENT_OVERRIDE_FIELDS.mcp).optional(),
  ...CopilotSettingsOverrideSchema.shape,
}).strict() as unknown as z.ZodType<ResidentProfileOverrides>;

/** `GET /api/residents/profiles/:id/overrides`: what the Copilot section of the Residents page edits. */
export interface ResidentProfileOverridesView {
  profileId: string;
  /** The profile's current revision: a write names it, compare-and-set. */
  revision: number;
  /** The shipped defaults of this build, before any override. */
  defaults: ResidentProfileRevision;
  overrides: ResidentProfileOverrides;
  /**
   * The stored overrides' own revision, 0 when there are none. A write may name it too: an
   * override that matches a default changes no profile revision, yet replaces what was stored.
   */
  overridesRevision: number;
  /** When the overrides were last written, or null when there are none. */
  updatedAt: number | null;
}

/**
 * Keep a model with its harness: when an override states either `agent` or `model`, it states
 * both, the other taken from `effective` (what the profile runs now). A model belongs to its
 * harness, so a stored model must never meet a different shipped default harness. The one field
 * an override stores that the operator may not have edited.
 */
export function coupleExecutionOverride(
  overrides: ResidentProfileOverrides,
  effective: Pick<ResidentProfileRevision, "execution">,
): ResidentProfileOverrides {
  const execution = overrides.execution;
  if (!execution || (execution.agent === undefined && execution.model === undefined)) return overrides;
  return {
    ...overrides,
    execution: {
      ...execution,
      agent: execution.agent ?? effective.execution.agent,
      model: execution.model === undefined ? effective.execution.model : execution.model,
    },
  };
}

/** Drop empty sections, so "nothing overridden" has one spelling. */
export function compactProfileOverrides(overrides: ResidentProfileOverrides): ResidentProfileOverrides {
  const out: Record<string, unknown> = {};
  for (const id of [...RESIDENT_OVERRIDE_SECTION_IDS, "tips", "dailyWake"] as const) {
    const section = overrides[id] as Record<string, unknown> | undefined;
    if (!section) continue;
    const fields = Object.fromEntries(Object.entries(section).filter(([, value]) => value !== undefined));
    if (Object.keys(fields).length > 0) out[id] = fields;
  }
  if (overrides.teachingLevel !== undefined) out.teachingLevel = overrides.teachingLevel;
  return out as ResidentProfileOverrides;
}

/**
 * Merge overrides over shipped defaults, field by field. Unvalidated: `resolveProfileOverrides`
 * is what a write and reconcile use.
 */
export function applyProfileOverrides(
  defaults: ResidentProfileRevision,
  overrides: ResidentProfileOverrides,
): ResidentProfileRevision {
  const merged: Record<string, unknown> = { ...defaults };
  for (const id of RESIDENT_OVERRIDE_SECTION_IDS) {
    const section = overrides[id];
    if (section && Object.keys(section).length > 0) merged[id] = { ...defaults[id], ...section };
  }
  return merged as ResidentProfileRevision;
}

/**
 * The settings a system resident runs: overrides merged over defaults and validated as a revision,
 * or why they cannot be. A delay outside the shipped bounds is refused here, because the bounds
 * themselves are not overridable.
 */
export function resolveProfileOverrides(
  defaults: ResidentProfileRevision,
  overrides: ResidentProfileOverrides,
): { ok: true; settings: ResidentProfileRevision } | { ok: false; error: string } {
  const parsed = ResidentProfileRevisionSchema.safeParse(applyProfileOverrides(defaults, overrides));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue ? `${issue.path.join(".") || "settings"}: ${issue.message}` : "these overrides are not valid" };
  }
  const { delaySeconds, minDelaySeconds, maxDelaySeconds } = parsed.data.loop;
  if (delaySeconds < minDelaySeconds || delaySeconds > maxDelaySeconds) {
    return { ok: false, error: `loop.delaySeconds: the cadence must be between ${minDelaySeconds} and ${maxDelaySeconds} seconds` };
  }
  return { ok: true, settings: parsed.data };
}

/**
 * The overrides an edited draft amounts to: every overridable field whose value differs from the
 * shipped default, with an execution override coupled to its harness. A field set back to its
 * default is no longer overridden, so it follows the next release's default again.
 */
export function residentOverridesFromDraft(
  defaults: ResidentProfileRevision,
  draft: ResidentProfileRevision,
): ResidentProfileOverrides {
  const out: Record<string, Record<string, unknown>> = {};
  for (const id of RESIDENT_OVERRIDE_SECTION_IDS) {
    const base = defaults[id] as Record<string, unknown>;
    const edited = draft[id] as Record<string, unknown>;
    for (const field of RESIDENT_OVERRIDE_FIELDS[id] as readonly string[]) {
      if (canonicalResidentJson(edited[field] ?? null) === canonicalResidentJson(base[field] ?? null)) continue;
      // An override never stores undefined: a field the draft cleared to absent is stated as null
      // only where the schema accepts it, and otherwise follows the default.
      if (edited[field] === undefined) continue;
      (out[id] ??= {})[field] = edited[field];
    }
  }
  // Keep a selection or inheritance edit coupled to the mode in which it was made.
  if (out.mcp && ("selected" in out.mcp || "inheritDefaults" in out.mcp)) {
    out.mcp.nativeSources = draft.mcp.nativeSources;
  }
  return coupleExecutionOverride(out as ResidentProfileOverrides, draft);
}

/** The overridden fields, as `section.field`, for the editor's markers. */
export function overriddenResidentFields(overrides: ResidentProfileOverrides): ReadonlySet<string> {
  const out = new Set<string>();
  for (const id of RESIDENT_OVERRIDE_SECTION_IDS) {
    for (const [field, value] of Object.entries(overrides[id] ?? {})) {
      if (value !== undefined) out.add(`${id}.${field}`);
    }
  }
  return out;
}

// ---- Copilot's own settings, as Copilot or the console menu changes them (Phase 5) ----

const SelfEditTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time of day, HH:MM");

/**
 * `update_copilot_settings` (`POST /mcp/copilot/settings`): the four groups Copilot may change about
 * itself (R3.4). Daily wake on/off and its time, tips on/off and how many a day, the teaching level,
 * and active hours. Any other key, the model, the spend cap, connectors and instructions among
 * them, is refused by the strict schema.
 */
export const COPILOT_SETTINGS_PATCH_FIELDS = {
  dailyWake: z.strictObject({
    enabled: z.boolean().optional().describe("Whether the daily wake runs at all"),
    time: SelfEditTimeSchema.nullable().optional().describe("HH:MM for the wake, or null for no chosen time"),
  }).optional(),
  tips: CopilotSettingsOverrideSchema.shape.tips,
  teachingLevel: CopilotSettingsOverrideSchema.shape.teachingLevel,
  activeHours: z.strictObject({
    enabled: z.boolean().optional(),
    days: z.array(z.number().int().min(0).max(6)).max(7).optional().describe("Days the hours apply, 0 is Sunday"),
    start: SelfEditTimeSchema.optional(),
    end: SelfEditTimeSchema.optional(),
    timeZone: z.string().min(1).max(64).nullable().optional(),
  }).optional(),
};
/**
 * The groups as one strict patch, as the route validates it. `update_copilot_settings` builds its
 * tool input from `COPILOT_SETTINGS_PATCH_FIELDS`, so the tool and the route share one definition.
 */
export const CopilotSettingsPatchSchema = z.strictObject(COPILOT_SETTINGS_PATCH_FIELDS).refine(
  (patch) => Object.values(patch).some((group) => group !== undefined),
  "name at least one of dailyWake, tips, teachingLevel or activeHours",
);
export type CopilotSettingsPatch = z.infer<typeof CopilotSettingsPatchSchema>;

/** Set or clear one field of an override section: a value equal to the shipped default is not stored. */
function overrideField(section: Record<string, unknown> | undefined, field: string, value: unknown, shipped: unknown): Record<string, unknown> {
  const next = { ...section };
  if (canonicalResidentJson(value ?? null) === canonicalResidentJson(shipped ?? null)) delete next[field];
  else next[field] = value;
  return next;
}

/**
 * The overrides a Copilot settings patch amounts to, on top of the ones stored: the one merge both
 * the console menu and `update_copilot_settings` write through. The patch replaces only the fields it
 * names. The daily wake's on/off is the profile loop's `enabled` and active hours the profile's
 * `schedule`, so neither has a second source; a field set back to its shipped default stops being
 * overridden. Every other override is kept as it was.
 */
export function copilotSettingsPatchOverrides(
  current: ResidentProfileOverrides,
  defaults: Pick<ResidentProfileRevision, "loop" | "schedule">,
  patch: CopilotSettingsPatch,
): ResidentProfileOverrides {
  const settings = copilotSettingsOverride(current);
  const next: ResidentProfileOverrides = { ...current };
  if (patch.tips) next.tips = { ...settings.tips, ...patch.tips };
  if (patch.teachingLevel !== undefined) next.teachingLevel = patch.teachingLevel;
  if (patch.dailyWake?.time !== undefined) next.dailyWake = { ...settings.dailyWake, time: patch.dailyWake.time };
  if (patch.dailyWake?.enabled !== undefined) {
    next.loop = overrideField(current.loop, "enabled", patch.dailyWake.enabled, defaults.loop.enabled) as ResidentProfileOverrides["loop"];
  }
  if (patch.activeHours) {
    let schedule = current.schedule as Record<string, unknown> | undefined;
    for (const [field, value] of Object.entries(patch.activeHours)) {
      if (value === undefined) continue;
      schedule = overrideField(schedule, field, value, (defaults.schedule as Record<string, unknown>)[field]);
    }
    next.schedule = schedule as ResidentProfileOverrides["schedule"];
  }
  return compactProfileOverrides(next);
}
