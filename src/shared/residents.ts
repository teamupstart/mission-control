import { HARNESS_CAPABILITIES } from "./harness-capabilities.ts";
// Resident profiles: named, revisioned bundles of persona, instructions, harness, model,
// effort and workspace that launch a long-running `resident` task in the Agent SDK.
//
// Browser-safe and free of `node:` imports. The daemon validates request bodies and stored
// revisions with these schemas; the dashboard renders the same section registry, so the
// editor, the store and the launch read one definition of a profile.
//
// Three registries live in this feature and later phases extend them by appending:
//
// - `RESIDENT_PROFILE_SECTIONS` (here): the named section schemas a revision is made of.
// - `RESIDENT_EDITOR_SECTIONS` (`src/web/residents/editor-sections.tsx`): how each section is
//   edited.
// - `RESIDENT_LAUNCH_CONTRIBUTORS` (`src/server/residents/launch.ts`): what each section adds
//   to an SDK launch.
//
// A section added later is optional with a default, so a revision saved before it existed
// parses unchanged. Revisions are immutable; a live run reads only the revision it pinned.

import { z } from "zod";
import { offersSdkRemoteControl, supportsEffort } from "./harness-capabilities.ts";
import { isClaudeModelFamily, modelLabel } from "./model.ts";
import { ModelIdSchema } from "./model-id.ts";
import { STANDING_INSTRUCTIONS_MAX_LENGTH } from "./standing-instructions.ts";
import { MAX_TASK_EXTRA_REPOS } from "./task.ts";
import { ResidentScheduleSectionSchema } from "./resident-schedule.ts";
import { BlankableSpokenNameSchema } from "./voice-names.ts";
import { SpeakerVoiceIdSchema } from "./voice-announcements.ts";
import { THINKING_LEVELS } from "./types.ts";
import type { AgentType } from "./types.ts";
import { BUG_FIX_INSPECTOR_FLAG_ID, COPILOT_FLAG_ID } from "./feature-flag-registry.ts";
import type { FeatureFlagId } from "./feature-flags.ts";

export const RESIDENT_OPERATOR_PAUSE_REASON = "Paused by operator";
/**
 * The pause reason Restart on new profile records on the run it ends. Durable proof that the
 * run was ended by a restart, which both an interrupted restart's retry and the replaced task's
 * `residentRestart` record read back.
 */
export const RESIDENT_RESTART_PAUSE_REASON = "Restarting on new profile";
/**
 * The automatic pause reason older daemons recorded while a resident's session needed a person.
 * The loop no longer writes it - an open request now holds wakes without pausing - but runs
 * persisted with it still exist, and the loop releases them on observation. Stored under this
 * exact spelling, so it is never reworded.
 */
export const RESIDENT_NEEDS_YOU_PAUSE_REASON = "needs-you";
/**
 * The pause reason the loop records when the provider refused a resident's turn as larger than
 * its model's context window, so the next wake is not refused the same way. The session's card
 * and the inbox carry the plain explanation (`Session.contextNotice`).
 */
export const RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON = "Paused: its last turn did not fit the model's context window";

/**
 * The harnesses a resident may run on, in picker order.
 *
 * A product decision rather than a capability inference: Pi also has an SDK runtime, and is
 * deliberately not offered. Gemini CLI joined with its pinned MCP set and compaction
 * (`HARNESS_CAPABILITIES.gemini`), and only while its preview feature flag is on: the editor
 * does not offer it and the daemon refuses to save or launch it otherwise. The daemon also
 * requires the harness to declare an SDK driver before it saves or launches a profile.
 */
export const RESIDENT_AGENTS = ["claude", "codex", "gemini"] as const satisfies readonly AgentType[];
export type ResidentAgent = (typeof RESIDENT_AGENTS)[number];

export function isResidentAgent(agent: AgentType): agent is ResidentAgent {
  return (RESIDENT_AGENTS as readonly AgentType[]).includes(agent);
}

export const RESIDENT_LIMITS = {
  nameLength: 80,
  descriptionLength: 500,
  instructionsLength: STANDING_INSTRUCTIONS_MAX_LENGTH,
  runInstructionsLength: 4_000,
  pathLength: 4_096,
  requestIdLength: 200,
  /**
   * Live profiles one machine may hold, and therefore the bound on the `residentProfiles`
   * SSE collection. Creation past it is refused rather than truncated, so the snapshot never
   * silently drops a profile an operator can see on the page.
   */
  liveProfiles: 200,
  /**
   * Archived profiles a settings snapshot carries, most recently archived first. Archive never
   * deletes rows, so history is unbounded; this keeps the resident catalog to (200 + 200)
   * profiles. Large instruction and loop text is checked against the snapshot file limit
   * in the backup tests. See `docs/residents.md`.
   */
  archivedInSnapshot: 200,
} as const;

/**
 * Who the profile is. The name is unique among live profiles.
 *
 * `referenceName` is what the operator says to address the resident by voice, when the profile
 * name is not something to say (`@shared/voice-names.ts`); absent or blank, the profile name is
 * said. Blank is how the editor clears it, because a save that omits a key keeps the previous
 * revision's (`preserveUnknownResidentSettings`). Optional with no default, so a revision saved
 * before it existed parses exactly as before. A spoken name, not a launch setting: the roster
 * reads it from the current revision.
 *
 * `voice` is the built-in Mission Control voice the resident announces in
 * (`@shared/voice-announcements.ts`). Unlike the reference name it is a launch setting: a run
 * speaks in the voice its pinned revision names, so an edit takes effect at the next launch.
 * Absent on a revision saved before it existed; such a run speaks in the profile's assigned
 * default, drawn once at random and kept.
 */
export const ResidentIdentitySectionSchema = z.object({
  name: z.string().trim().min(1, "a resident needs a name").max(RESIDENT_LIMITS.nameLength),
  description: z.string().max(RESIDENT_LIMITS.descriptionLength).default(""),
  referenceName: BlankableSpokenNameSchema.optional(),
  voice: SpeakerVoiceIdSchema.optional(),
  /**
   * A system resident (C1 in `docs/plans/copilot/phased-plan.md`): one the daemon launches and
   * relaunches by itself, customized through overrides rather than edits, and kept off the
   * drawer, the dock and the Board. Only a shipped built-in states it; every request schema
   * strips it, so no operator profile can claim it. Read through `isSystemResident`.
   */
  system: z.boolean().optional(),
  /**
   * A copilot: a shipped, in-built helper (Copilot and Sidekick) that `mctl ls --copilot` lists
   * apart from residents. A category of its own, not `system`: that one carries launch and relaunch
   * semantics, and Sidekick is not a system resident. Only a shipped built-in states it; every
   * request schema strips it. Read through `isCopilotResident`.
   */
  copilot: z.boolean().optional(),
});
/** Identity as a request may carry it: `system` and `copilot` are the shipped built-ins' alone. */
const ResidentIdentityRequestSchema = ResidentIdentitySectionSchema.omit({ system: true, copilot: true });

/**
 * The Library Persona whose guidance becomes the resident's standing role, or `""` for none: a
 * resident may run on its profile instructions alone. `residentRoleProblem` refuses a profile
 * with neither.
 */
export const ResidentPersonaSectionSchema = z.object({
  personaId: z.string().max(200).default(""),
});

/** Markdown added after the persona, if any, in the resident's standing instructions. */
export const ResidentInstructionsSectionSchema = z.object({
  markdown: z.string().max(RESIDENT_LIMITS.instructionsLength).default(""),
});

/** Refuse a reasoning effort the chosen harness does not offer. */
function refineResidentEffort(value: { agent: ResidentAgent; effort: string | null }, ctx: z.RefinementCtx): void {
  if (value.effort !== null && !supportsEffort(value.agent, value.effort as (typeof THINKING_LEVELS)[number])) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["effort"],
      message: `reasoning effort ${value.effort} is not supported by ${value.agent}`,
    });
  }
}

/**
 * What moves a run to its fallback. Persisted in profile revisions: append-only, never renamed.
 *
 * - `harness-unavailable`: at launch, the primary harness is not installed or, for Claude Code,
 *   not signed in. The run launches on the fallback directly.
 * - `provider-exhausted`: mid-run, the primary provider ends a turn because the account is out of
 *   usage. The run ends and a new run starts on the fallback (`src/server/residents/fallback.ts`).
 */
export const RESIDENT_FALLBACK_TRIGGERS = ["harness-unavailable", "provider-exhausted"] as const;
export type ResidentFallbackTrigger = (typeof RESIDENT_FALLBACK_TRIGGERS)[number];

/**
 * When a run on its fallback goes back to its primary. Persisted: append-only.
 *
 * - `next-wake`: at the first scheduled wake after the primary is available again (for Claude,
 *   every stored usage window has reset and it is signed in), and only at an idle moment.
 */
export const RESIDENT_FALLBACK_RETURN_POLICIES = ["next-wake"] as const;
export type ResidentFallbackReturnPolicy = (typeof RESIDENT_FALLBACK_RETURN_POLICIES)[number];

/**
 * A resident's model fallback: the second harness, model and effort a run moves to when its
 * primary cannot run it, and the triggers that move it. Only read while the
 * `resident-model-fallback` preview is on; off, a stored fallback is kept but ignored.
 */
export const ResidentExecutionFallbackSchema = z
  .object({
    agent: z.enum(RESIDENT_AGENTS),
    model: ModelIdSchema.nullable().default(null),
    effort: z.enum(THINKING_LEVELS).nullable().default(null),
    triggers: z
      .array(z.enum(RESIDENT_FALLBACK_TRIGGERS))
      .max(RESIDENT_FALLBACK_TRIGGERS.length)
      .min(1, "a fallback needs at least one trigger")
      .default([...RESIDENT_FALLBACK_TRIGGERS])
      .transform((triggers) => RESIDENT_FALLBACK_TRIGGERS.filter((trigger) => triggers.includes(trigger))),
    returnPolicy: z.enum(RESIDENT_FALLBACK_RETURN_POLICIES).default("next-wake"),
  })
  .superRefine(refineResidentEffort);
export type ResidentExecutionFallback = z.infer<typeof ResidentExecutionFallbackSchema>;

/**
 * Which harness runs the resident, and with what model and effort. `null` follows the
 * harness's own default at launch.
 *
 * `fallback` is the model fallback (`ResidentExecutionFallbackSchema`), or null for none. A
 * revision saved before it existed parses with null. Its harness must differ from the primary's:
 * a fallback answers a harness or an account being unavailable, which the same harness would be.
 */
export const ResidentExecutionSectionSchema = z
  .object({
    agent: z.enum(RESIDENT_AGENTS).default("claude"),
    model: ModelIdSchema.nullable().default(null),
    effort: z.enum(THINKING_LEVELS).nullable().default(null),
    // Absent on every revision saved without one, so an older revision round-trips unchanged.
    fallback: ResidentExecutionFallbackSchema.nullish(),
  })
  .superRefine((value, ctx) => {
    refineResidentEffort(value, ctx);
    if (value.fallback && value.fallback.agent === value.agent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fallback", "agent"],
        message: "the fallback must run on a different harness from the primary",
      });
    }
  });
export type ResidentExecutionSection = z.infer<typeof ResidentExecutionSectionSchema>;

/**
 * Which of its profile's executions a run launched on. Persisted in
 * `resident_runs.execution_slot`: append-only, never renamed. A run never changes slot; moving
 * between them ends the run and launches another.
 */
export const RESIDENT_EXECUTION_SLOTS = ["primary", "fallback"] as const;
export type ResidentExecutionSlot = (typeof RESIDENT_EXECUTION_SLOTS)[number];

/** Whether a profile's fallback, if any, answers this trigger. */
export function residentFallbackFor(
  execution: Pick<ResidentExecutionSection, "fallback">,
  trigger: ResidentFallbackTrigger,
): ResidentExecutionFallback | null {
  return execution.fallback?.triggers.includes(trigger) ? execution.fallback : null;
}

/** One repository path as a resident profile or launch request spells it. */
const ResidentRepoPathSchema = z.string().trim().min(1).max(RESIDENT_LIMITS.pathLength);

/**
 * Secondary repositories attached beside a primary one, in the order the launch manifest lists
 * them. Bounded like a task dispatch's, and refused when a path is named twice: only the daemon
 * resolves two spellings to one checkout, so this is the string-equality half of that rule.
 */
const ResidentAdditionalReposSchema = z
  .array(ResidentRepoPathSchema)
  .max(MAX_TASK_EXTRA_REPOS)
  .superRefine((paths, ctx) => {
    const seen = new Set<string>();
    for (const [index, path] of paths.entries()) {
      if (seen.has(path)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: `${path} is attached twice` });
      seen.add(path);
    }
  });

/**
 * Why a primary repository and its attached repositories cannot launch together, or null.
 * Attached repositories need a primary: a repository-free resident runs in a private working
 * directory with no worktree for a manifest to sit beside.
 */
export function residentRepoSetProblem(primary: string | null, additional: readonly string[]): string | null {
  if (additional.length === 0) return null;
  if (!primary?.trim()) return "attached repositories need a primary repository; choose one or detach them";
  if (additional.includes(primary.trim())) return `${primary.trim()} is already the primary repository`;
  return null;
}

/**
 * The repositories Dispatch pre-fills; a null primary launches in a Mission-owned workspace.
 * `additionalRepoRoots` attaches secondary repositories to a launch with a primary, exactly as
 * **+ Add another repo** does for a dispatched task.
 */
export const ResidentWorkspaceSectionSchema = z
  .object({
    defaultRepoRoot: ResidentRepoPathSchema.nullable().default(null),
    additionalRepoRoots: ResidentAdditionalReposSchema.default([]),
  })
  .superRefine((value, ctx) => {
    const problem = residentRepoSetProblem(value.defaultRepoRoot, value.additionalRepoRoots);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["additionalRepoRoots"], message: problem });
  });

/**
 * The marker palette: the colors a resident's border glow may take, in swatch order.
 *
 * Persisted by id in `board.colorId`, so the list is APPEND-ONLY: never rename, reorder or
 * remove an id. Each id names a CSS token, `--resident-<id>` in `src/web/styles.css`, so a color
 * is always a themed token and never an arbitrary value a profile could carry. The first entry
 * is the default.
 */
export const RESIDENT_MARKER_COLORS = [
  { id: "cyan", label: "Cyan" },
  { id: "violet", label: "Violet" },
  { id: "amber", label: "Amber" },
  { id: "rose", label: "Rose" },
  { id: "lime", label: "Lime" },
  { id: "blue", label: "Blue" },
  { id: "orange", label: "Orange" },
  { id: "teal", label: "Teal" },
] as const;
export type ResidentMarkerColorId = (typeof RESIDENT_MARKER_COLORS)[number]["id"];
export const RESIDENT_MARKER_COLOR_IDS = RESIDENT_MARKER_COLORS.map((color) => color.id);
export const RESIDENT_MARKER_LABEL_MAX = 4;

/**
 * The color a stored id draws as. An id this build does not know - one a newer build appended -
 * draws as the first color rather than failing the whole revision, which is why the schema
 * below accepts any token-shaped id and only the editor restricts the choice.
 */
export function residentMarkerColor(id: string): ResidentMarkerColorId {
  return (RESIDENT_MARKER_COLOR_IDS as readonly string[]).includes(id)
    ? (id as ResidentMarkerColorId)
    : RESIDENT_MARKER_COLORS[0].id;
}

/**
 * How the resident is found on the board: its border-glow color, the label on its chip, and
 * whether its sessions sort first in their column. A live run reads these from its pinned
 * revision, so editing them reaches the next launch, never a running resident.
 */
export const ResidentBoardSectionSchema = z.object({
  colorId: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/, "marker color must be a palette id")
    .default(RESIDENT_MARKER_COLORS[0].id),
  /** The chip's text. `null` derives it from the name (`residentMarkerLabel`). */
  label: z
    .string()
    .trim()
    .min(1, "a marker label needs at least one character")
    .max(RESIDENT_MARKER_LABEL_MAX, `a marker label is at most ${RESIDENT_MARKER_LABEL_MAX} characters`)
    .nullable()
    .default(null),
  pin: z.boolean().default(true),
});
export type ResidentBoardSection = z.infer<typeof ResidentBoardSectionSchema>;

/**
 * What the resident may do beyond its own session. Off by default.
 *
 * `controlOtherSessions` does not grant anything by itself: it says the run MAY receive the
 * existing session-control grant, and the only thing that gives it is the operator's Launch click
 * in the desktop app (`docs/security.md`, Delegated session control). A launch from anywhere else
 * starts without control. A live run reads this from its pinned revision.
 */
export const ResidentAuthoritySectionSchema = z.object({
  controlOtherSessions: z.boolean().default(false),
  inspectOtherSessions: z.boolean().optional(),
}).refine(value => !(value.controlOtherSessions && value.inspectOtherSessions), {
  message: "Choose either inspection or control of other sessions",
});
export type ResidentAuthoritySection = z.infer<typeof ResidentAuthoritySectionSchema>;

/**
 * Remote Control on while running (`remote-control` preview, D3): every run of this revision turns
 * Remote Control on as it starts, so the operator can reach it from claude.ai/code and the Claude
 * app. A pinned field like the loop: a live run reads it from the revision it launched with. A
 * revision written before it existed has no section and reads as off.
 *
 * Operator-only: it exposes every run to each device signed in to the operator's claude.ai
 * account, so only the dashboard may turn it on (`docs/residents.md#remote-control`). Never offered
 * for Copilot (D27), and only on a harness whose Agent SDK driver has Remote Control.
 */
export const ResidentRemoteControlSectionSchema = z.object({
  onWhileRunning: z.boolean().default(false),
});
export type ResidentRemoteControlSection = z.infer<typeof ResidentRemoteControlSectionSchema>;

/** Why a profile on this harness cannot turn Remote Control on while running. */
export const RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL = "Remote Control is available for Claude Code residents only.";

/** Whether a resident on `agent` can have Remote Control: residents always run on the Agent SDK. */
export function residentRemoteControlOffered(agent: AgentType): boolean {
  return offersSdkRemoteControl(agent, "sdk");
}

/** Whether a pinned or draft revision turns Remote Control on for each run. Absent reads as off. */
export function residentRemoteControlOn(settings: { remoteControl?: { onWhileRunning?: boolean } | null }): boolean {
  return settings.remoteControl?.onWhileRunning === true;
}

export type SessionGrantScope = "read" | "control";

export function residentGrantScope(authority: ResidentAuthoritySection): SessionGrantScope | null {
  if (authority.inspectOtherSessions) return "read";
  return authority.controlOtherSessions ? "control" : null;
}

/** The session menu respects the resident's pinned inspection scope on every conversation. */
export function residentSessionMenuScope(authority: ResidentAuthoritySection): SessionGrantScope {
  return residentGrantScope(authority) ?? "control";
}

/** How many MCP servers one profile may select. */
export const RESIDENT_MCP_SELECTION_MAX = 32;

/**
 * One selected MCP server. A global server is named by the harness whose configuration holds
 * it, so a profile that changes harness cannot silently keep another harness's server. A custom
 * server is named by its Mission Control id, so renaming it does not break the selection.
 */
export const ResidentMcpServerRefSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("global"),
    agent: z.enum(RESIDENT_AGENTS),
    name: z.string().min(1).max(128),
  }),
  z.object({
    source: z.literal("custom"),
    id: z.string().guid("a custom MCP server is named by its id"),
  }),
]);
export type ResidentMcpServerRef = z.infer<typeof ResidentMcpServerRefSchema>;

/** The stable identity of a selection, for de-duplication and comparison. */
export function residentMcpRefKey(ref: ResidentMcpServerRef): string {
  return ref.source === "global" ? `global:${ref.agent}:${ref.name}` : `custom:${ref.id}`;
}

/**
 * Where a run's MCP servers come from. Append-only: a value is the JSON every stored revision
 * carries.
 *
 * - `pinned`: the exact set a launch resolves and snapshots, which every start and resume reads.
 * - `all`: everything the harness loads natively, read afresh at every start, plus Mission Control's
 *   server and the profile's custom servers. Not pinned, and offered only where
 *   `HARNESS_CAPABILITIES[agent].mcpSelection.allNativeSources` is set.
 */
export const RESIDENT_MCP_NATIVE_SOURCES = ["pinned", "all"] as const;
export type ResidentMcpNativeSources = (typeof RESIDENT_MCP_NATIVE_SOURCES)[number];

/**
 * Which MCP servers a run starts with, besides Mission Control's own, which is always attached.
 *
 * With `nativeSources` pinned, `inheritDefaults` adds every global server the harness configures
 * at launch, and the selection is added either way. A run snapshots the resulting set at launch
 * and never reads the native configuration again, so a later edit there reaches the next launch
 * only. With `nativeSources` all, the harness loads its own servers itself, so `inheritDefaults`
 * and a selected global server have nothing to add; only the selected custom servers are
 * snapshotted. Both stay stored, so switching back to pinned restores them.
 */
const ResidentMcpSourceModeSchema = z.enum(RESIDENT_MCP_NATIVE_SOURCES);
const ResidentMcpInputSchema = z
  .object({
    nativeSources: ResidentMcpSourceModeSchema.optional(),
    /** Opt-in workaround for Claude's plugin/connector double suppression. Only applies to all native sources. */
    disableClaudeAiConnectors: z.boolean().optional(),
    inheritDefaults: z.boolean().default(true),
    selected: z
      .array(ResidentMcpServerRefSchema)
      .max(RESIDENT_MCP_SELECTION_MAX, `a profile selects at most ${RESIDENT_MCP_SELECTION_MAX} MCP servers`)
      .default([]),
  })
  .superRefine((value, ctx) => {
    const keys = value.selected.map(residentMcpRefKey);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["selected"], message: "an MCP server is selected twice" });
    }
  });
// Revisions written before source modes existed always used the pinned set.
export const ResidentMcpSectionSchema = ResidentMcpInputSchema.safeExtend({
  nativeSources: ResidentMcpSourceModeSchema.default("pinned"),
});
export type ResidentMcpSection = z.infer<typeof ResidentMcpSectionSchema>;

/** Older clients can request a pinned set by selecting servers or turning off inheritance. */
export function newResidentMcpSettings(agent: AgentType, mcp = ResidentMcpInputSchema.parse({})): ResidentMcpSection {
  const useNative = HARNESS_CAPABILITIES[agent].mcpSelection?.allNativeSources
    && mcp.inheritDefaults && mcp.selected.length === 0;
  return { ...mcp, nativeSources: mcp.nativeSources ?? (useNative ? "all" : "pinned") };
}

/** A string's user-perceived characters, so an accented letter or an emoji counts once. */
function graphemes(text: string): string[] {
  return [...new Intl.Segmenter("en-US", { granularity: "grapheme" }).segment(text)]
    .map((part) => part.segment);
}

/** A system wake must never reach a connector. Without a per-call gate the
 * fallback runs without connectors on every turn, even in a read-only sandbox. */
export function residentFallbackWithholdsMcp(settings: ResidentProfileRevision): boolean {
  const fallback = settings.execution.fallback;
  return settings.identity.system === true && !!fallback && !HARNESS_CAPABILITIES[fallback.agent].builtinToolAllowlist;
}

/**
 * The pinned revision as a run on its fallback reads it: the fallback's harness, model and
 * effort. Keep the primary selections as provenance. The daemon checks pinned
 * definitions for portability. All-native profiles load the destination's own configuration.
 */
export function residentFallbackSettings(settings: ResidentProfileRevision): ResidentProfileRevision {
  const fallback = settings.execution.fallback;
  if (!fallback) return settings;
  const mcp = settings.mcp;
  const withheld = residentFallbackWithholdsMcp(settings);
  return {
    ...settings,
    execution: { agent: fallback.agent, model: fallback.model, effort: fallback.effort, fallback },
    mcp: withheld ? { ...mcp, nativeSources: "pinned", inheritDefaults: false, selected: [] } : mcp,
  };
}

/**
 * The label a name gives when the profile sets none: the initials of a multi-word name
 * ("Triage Bot" is TB, "Docs Gardener Weekly" is DGW), or the first three letters of a single
 * word ("Triage" is TRI), upper-cased.
 *
 * Capped at `RESIDENT_MARKER_LABEL_MAX` characters AFTER upper-casing, counted by grapheme:
 * upper-casing can lengthen text (`ß` becomes `SS`), so four initials can become eight.
 */
export function defaultResidentMarkerLabel(name: string): string {
  // Combining marks (`\p{M}`) belong to the word they decorate: a decomposed `é` is one letter.
  const words = name.trim().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  if (words.length === 0) return "RES";
  const label = words.length === 1
    ? graphemes(words[0]!).slice(0, 3).join("")
    : words.slice(0, RESIDENT_MARKER_LABEL_MAX).map((word) => graphemes(word)[0]).join("");
  return graphemes(label.toLocaleUpperCase("en-US")).slice(0, RESIDENT_MARKER_LABEL_MAX).join("");
}

/** What a revision draws on the board: the resolved color, chip label and pin. */
export interface ResidentMarker {
  colorId: ResidentMarkerColorId;
  label: string;
  pin: boolean;
}

export function residentMarker(settings: Pick<ResidentProfileRevision, "identity" | "board">): ResidentMarker {
  return {
    colorId: residentMarkerColor(settings.board.colorId),
    label: settings.board.label ?? defaultResidentMarkerLabel(settings.identity.name),
    pin: settings.board.pin,
  };
}

/**
 * The named sections a profile revision is composed of, in editor order.
 *
 * Append a section here, with `.default({})` when its own fields all have defaults, and the
 * revision schema below picks it up. Never rename a key: it is the JSON key every stored
 * revision carries.
 */
export const RESIDENT_LOOP_PROMPT = "Continue your standing task. Check what has changed since your last iteration, act on it, and end with a one-line status. Before asking the operator anything, check whether your earlier questions were answered, and do not ask again a question that is still open. Call `schedule_next_iteration` if you need to wake sooner or later than usual.";

/**
 * Sent with every resident `/compact`, ahead of the profile's own focus.
 *
 * Without it the summarizer's generic template names "Begin your standing task." as the
 * primary request and the last item in flight as the next step, so the resident resumes that
 * item rather than its mandate. One line, because it rides on the command's argument line.
 */
export const RESIDENT_COMPACTION_FOCUS = "This is a long-running resident whose standing task is defined in its standing instructions. Under the primary request, restate that standing task and every instruction, correction or decision the operator gave in this conversation verbatim, not paraphrased. Report the most recent item only as current work, never as the primary request.";

/** The focus a resident's compaction is sent with: the built-in focus, then the profile's own. */
export function residentCompactionFocus(profileFocus: string): string {
  return [RESIDENT_COMPACTION_FOCUS, profileFocus.trim()].filter(Boolean).join(" ");
}

/**
 * A loop section as a request carries it. `enabled` is optional here, like the MCP mode: a new
 * profile that omits it starts with the loop off, and an edit that omits it keeps what the
 * revision it edited had (`ResidentManager.updateProfile`).
 */
export const ResidentWakeDelaySecondsSchema = z.number().int().min(1).max(604_800);

const ResidentLoopInputSchema = z.object({
  /**
   * Whether the daemon wakes the resident on its cadence. Off, the resident runs its opening
   * turn and then acts only on the operator's messages, answers and reviews: no loop prompt,
   * no `schedule_next_iteration`, no rolling caps or active hours. Compaction still runs.
   */
  enabled: z.boolean().optional(),
  prompt: z.string().trim().min(1).max(8_000).default(RESIDENT_LOOP_PROMPT),
  delaySeconds: ResidentWakeDelaySecondsSchema.default(300),
  minDelaySeconds: z.number().int().min(1).max(604_800).default(60),
  maxDelaySeconds: z.number().int().min(1).max(604_800).default(3_600),
  iterationCap: z.number().int().positive().max(100_000).nullable().default(200),
  spendCapUsd: z.number().positive().max(100_000).nullable().default(20),
  contextThreshold: z.number().min(1).max(95).default(70),
  compactionFocus: z.string().max(2_000).default(""),
});
const delaysInOrder = (value: { minDelaySeconds: number; maxDelaySeconds: number }) => value.minDelaySeconds <= value.maxDelaySeconds;
const delayOrderIssue = () => ({ message: "minimum delay must not exceed maximum delay", path: ["minDelaySeconds"] });
const ResidentLoopRequestSectionSchema = ResidentLoopInputSchema.refine(delaysInOrder, delayOrderIssue());

/**
 * The loop fields a save would reject. On call the editor hides the loop's own fields, but they
 * are still validated, so one that is invalid stays shown until it is corrected. Delays out of
 * order name both bounds.
 */
export function residentLoopInvalidFields(loop: unknown): ReadonlySet<string> {
  const parsed = ResidentLoopRequestSectionSchema.safeParse(loop);
  const fields = new Set<string>();
  if (parsed.success) return fields;
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === "string") fields.add(key);
  }
  if (fields.has("minDelaySeconds")) fields.add("maxDelaySeconds");
  return fields;
}
/**
 * A stored loop section. A revision written before the loop could be turned off has no
 * `enabled`, and reads as on: every profile that existed then keeps looping.
 */
export const ResidentLoopSectionSchema = ResidentLoopInputSchema.safeExtend({
  enabled: z.boolean().default(true),
}).refine(delaysInOrder, delayOrderIssue());
export type ResidentLoopSettings = z.infer<typeof ResidentLoopSectionSchema>;

const CADENCE_UNITS = [
  { seconds: 3600, short: "h", one: "hour", many: "hours" },
  { seconds: 60, short: "m", one: "minute", many: "minutes" },
  { seconds: 1, short: "s", one: "second", many: "seconds" },
] as const;

/**
 * A cadence in the largest whole unit. Short: "5m", "45m", "2h", "90s". Long, to follow
 * "every": "5 minutes", "hour", "2 hours", "90 seconds". Both forms choose the same unit.
 */
export function residentCadenceLabel(seconds: number, form: "short" | "long" = "short"): string {
  const unit = CADENCE_UNITS.find((candidate) => seconds % candidate.seconds === 0) ?? CADENCE_UNITS[2];
  const count = seconds / unit.seconds;
  if (form === "short") return `${count}${unit.short}`;
  return count === 1 ? unit.one : `${count} ${unit.many}`;
}

/** Whether a pinned or draft loop section wakes its resident on a cadence. */
export function residentLoops(loop: { enabled?: boolean } | null | undefined): boolean {
  return loop?.enabled !== false;
}

export const ScheduleNextIterationSchema = z.object({
  delaySeconds: z.number().finite().nonnegative().max(31_536_000),
  reason: z.string().trim().max(500).default(""),
  callId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/),
}).strict();
export type ResidentPacingRequest = z.infer<typeof ScheduleNextIterationSchema>;
export interface ResidentPacingReceipt {
  callId: string;
  delaySeconds: number;
  pending: boolean;
  nextWakeAt: number | null;
}

/** Append-only persisted loop states. */
export type ResidentLoopState = "working" | "waiting" | "compacting" | "paused" | "ended";
export interface ResidentLoopStatus {
  loopState: ResidentLoopState;
  iteration: number;
  lastSeq: number;
  nextWakeAt: number | null;
  consumedGeneration: number | null;
  pauseReason: string | null;
  wakeReason: string | null;
  /** When Run now was pressed while the resident was busy; it runs once the session is idle. */
  runRequestedAt: number | null;
}

export const RESIDENT_PROFILE_SECTIONS = {
  identity: ResidentIdentitySectionSchema,
  persona: ResidentPersonaSectionSchema.prefault({}),
  instructions: ResidentInstructionsSectionSchema.prefault({}),
  execution: ResidentExecutionSectionSchema.prefault({}),
  workspace: ResidentWorkspaceSectionSchema.prefault({}),
  board: ResidentBoardSectionSchema.prefault({}),
  authority: ResidentAuthoritySectionSchema.prefault({}),
  loop: ResidentLoopSectionSchema.prefault({}),
  mcp: ResidentMcpSectionSchema.prefault({}),
  /** Active hours: when the loop may wake the resident. Off by default: always awake. */
  schedule: ResidentScheduleSectionSchema.prefault({}),
  /** Remote Control on while running. Off by default, and for every revision written before it. */
  remoteControl: ResidentRemoteControlSectionSchema.prefault({}),
} as const;

export type ResidentProfileSectionId = keyof typeof RESIDENT_PROFILE_SECTIONS;
export const RESIDENT_PROFILE_SECTION_IDS = Object.keys(
  RESIDENT_PROFILE_SECTIONS,
) as ResidentProfileSectionId[];

/**
 * One immutable profile revision, as stored and as read back.
 *
 * Not `.strict()`: a revision written by a newer build may carry a section this build does
 * not know, and reading it must still succeed. Request bodies use the strict variant.
 */
export const ResidentProfileRevisionSchema = z.object(RESIDENT_PROFILE_SECTIONS);
export type ResidentProfileRevision = z.infer<typeof ResidentProfileRevisionSchema>;
/** What an editor may submit before defaults apply. */
export type ResidentProfileRevisionInput = z.input<typeof ResidentProfileRevisionSchema>;

/** A stored revision as JSON, including any section or field a newer build wrote. */
export type StoredResidentSettings = Record<string, unknown>;

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Carry forward what this build does not know.
 *
 * `known` is what this build parsed and validated - a request body, or a section it rewrote.
 * Every key `stored` holds that `known` lacks, at any depth, is copied over unchanged: a section
 * or a field a newer build added. Known keys always come from `known`, so validation of what
 * this build understands is never bypassed, and nothing it does not understand is dropped by
 * reading a revision and saving it again.
 */
export function preserveUnknownResidentSettings(
  stored: unknown,
  known: Record<string, unknown>,
): StoredResidentSettings {
  if (!plainObject(stored)) return { ...known };
  const out: Record<string, unknown> = { ...known };
  for (const [key, value] of Object.entries(stored)) {
    if (!(key in known)) out[key] = value;
    else if (plainObject(value) && plainObject(known[key])) {
      out[key] = preserveUnknownResidentSettings(value, known[key] as Record<string, unknown>);
    }
  }
  return out;
}

/**
 * Why a profile gives its resident no role: no Persona and no profile instructions. Checked on
 * save through the request schema and again at launch, never on read, so a stored revision is
 * always readable.
 */
export function residentRoleProblem(settings: Pick<ResidentProfileRevision, "persona" | "instructions">): string | null {
  return settings.persona.personaId === "" && settings.instructions.markdown.trim() === ""
    ? "choose a Persona or write profile instructions"
    : null;
}

function validateResidentRole(settings: Pick<ResidentProfileRevision, "persona" | "instructions">, ctx: z.RefinementCtx) {
  const problem = residentRoleProblem(settings);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["instructions", "markdown"], message: problem });
}

/** A save may turn Remote Control on only for a harness that has it (checked on save, never on read). */
function validateResidentRemoteControl(settings: Pick<ResidentProfileRevision, "execution" | "remoteControl">, ctx: z.RefinementCtx) {
  if (residentRemoteControlOn(settings) && !residentRemoteControlOffered(settings.execution.agent)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["remoteControl", "onWhileRunning"], message: RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL });
  }
}

/** Requests refuse unknown top-level sections. Only creation supplies a harness-specific MCP default. */
export const ResidentProfileRevisionRequestSchema = ResidentProfileRevisionSchema.strict()
  .extend({
    identity: ResidentIdentityRequestSchema,
    mcp: ResidentMcpInputSchema.prefault({}),
    loop: ResidentLoopRequestSectionSchema.prefault({}),
  })
  .superRefine(validateResidentRole)
  .superRefine(validateResidentRemoteControl);
export type ResidentProfileRevisionRequest = z.infer<typeof ResidentProfileRevisionRequestSchema>;
/** A new profile: the harness's MCP default, and the loop off unless the request turns it on. */
export const NewResidentProfileSettingsSchema = ResidentProfileRevisionRequestSchema
  .transform((settings) => ({
    ...settings,
    mcp: newResidentMcpSettings(settings.execution.agent, settings.mcp),
    loop: { ...settings.loop, enabled: settings.loop.enabled ?? false },
  }));

/**
 * What a new profile holds in every section a request does not set: the settings of a profile
 * given only a name and a role, minus the sections that name or describe that role. The one
 * place a client (`mctl resident create`) learns a default, so none keeps a copy of its own.
 */
export const ResidentProfileDefaultsSchema = ResidentProfileRevisionSchema.omit({
  identity: true,
  persona: true,
  instructions: true,
});
export type ResidentProfileDefaults = z.infer<typeof ResidentProfileDefaultsSchema>;

export function residentNewProfileDefaults(): ResidentProfileDefaults {
  const { identity: _identity, persona: _persona, instructions: _instructions, ...defaults } = NewResidentProfileSettingsSchema.parse({
    identity: { name: "defaults" },
    instructions: { markdown: "defaults" },
  });
  return ResidentProfileDefaultsSchema.parse(defaults);
}

/**
 * A profile as the catalog, the browser and `mctl` see it: the identity plus its current revision.
 * The type is derived from this schema, so a field added here reaches every reader and `--json`.
 */
export const ResidentProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** The current revision number; every save writes revision + 1. */
  revision: z.number().int().positive(),
  archivedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** The current revision's body. New launches pin this revision. */
  settings: ResidentProfileRevisionSchema,
  /**
   * Ships with Mission Control (`residents/*.md`): read-only, never archived, and replaced by a
   * new revision when an upgrade changes it. Absent on an operator's profile.
   */
  builtin: z.literal(true).optional(),
});
export type ResidentProfile = z.infer<typeof ResidentProfileSchema>;

/**
 * The id prefix of a built-in resident profile, `builtin:<document slug>`. Durable: a run and
 * its history name the id, so a shipped slug is never renamed.
 */
export const BUILTIN_RESIDENT_PROFILE_ID_PREFIX = "builtin:";
export const BUG_FIX_INSPECTOR_PROFILE_ID = `${BUILTIN_RESIDENT_PROFILE_ID_PREFIX}bug-fix-inspector`;
/** The built-in Sidekick's profile id: Copilot's console offers to open or launch it (`docs/copilot.md#copilot-and-sidekick`). */
export const SIDEKICK_PROFILE_ID = `${BUILTIN_RESIDENT_PROFILE_ID_PREFIX}sidekick`;

/**
 * The preview flag a built-in resident profile follows, or null for one that is always offered.
 * While the flag is off the profile is neither listed nor launched; its revisions stay for any
 * run that pinned them.
 */
export function residentProfileFlag(id: string): FeatureFlagId | null {
  return id === BUG_FIX_INSPECTOR_PROFILE_ID ? BUG_FIX_INSPECTOR_FLAG_ID : null;
}

export function isBuiltinResidentProfileId(id: string): boolean {
  return id.startsWith(BUILTIN_RESIDENT_PROFILE_ID_PREFIX);
}

/**
 * Anything that names a resident profile and carries its identity: a profile, a run or a run
 * summary. A run reads the revision it pinned, which for a system resident always says so.
 */
export type ResidentSystemSubject =
  | { id: string; profileId?: undefined; settings: { identity: { system?: boolean } } }
  | { profileId: string; settings: { identity: { system?: boolean } } };

/**
 * Whether this is a system resident (C1): a shipped built-in whose identity says `system`. The
 * one test for it; code never compares the Copilot profile id. Both halves are required, so an
 * operator profile restored from a crafted snapshot can never become one.
 */
export function isSystemResident(subject: ResidentSystemSubject): boolean {
  const id = subject.profileId ?? (subject as { id: string }).id;
  return isBuiltinResidentProfileId(id) && subject.settings.identity.system === true;
}

/** Anything `isCopilotResident` reads: a profile, a run or a run summary, like `ResidentSystemSubject`. */
export type ResidentCopilotSubject =
  | { id: string; profileId?: undefined; settings: { identity: { copilot?: boolean } } }
  | { profileId: string; settings: { identity: { copilot?: boolean } } };

/**
 * Whether this is a copilot: a shipped built-in whose identity says `copilot`. The one test for it,
 * so a listing never compares a profile id. Both halves are required, so an operator profile
 * restored from a crafted snapshot can never become one.
 */
export function isCopilotResident(subject: ResidentCopilotSubject): boolean {
  const id = subject.profileId ?? (subject as { id: string }).id;
  return isBuiltinResidentProfileId(id) && subject.settings.identity.copilot === true;
}

/**
 * The profiles or runs a board surface lists: every one but a system resident's. The drawer, the
 * dock, the launch lists, the markers and the palette build their lists through this, so Copilot
 * appears only in its own section of the Residents page.
 */
export function withoutSystemResidents<T extends ResidentSystemSubject>(items: readonly T[]): T[] {
  return items.filter((item) => !isSystemResident(item));
}

/**
 * The preview flag a profile follows: a system resident follows `copilot`, the one system
 * resident's flag, and every other profile `residentProfileFlag`. While it is off the profile is
 * neither listed nor launched.
 */
export function residentProfileFlagFor(profile: { id: string; settings: { identity: { system?: boolean } } }): FeatureFlagId | null {
  return isSystemResident(profile) ? COPILOT_FLAG_ID : residentProfileFlag(profile.id);
}

/**
 * How a choice names a profile where a built-in and an operator's own profile may read the same:
 * an operator profile authored under a built-in's name before it shipped keeps that name, and
 * both are listed, so a built-in says so.
 */
export function residentProfileChoiceName(profile: Pick<ResidentProfile, "name" | "builtin">): string {
  return profile.builtin ? `${profile.name} (built-in)` : profile.name;
}

/**
 * The launch-state vocabulary of a resident run. Persisted in `resident_runs.launch_state`
 * and read back by exact value: append, never rename or reorder.
 */
export const RESIDENT_LAUNCH_STATES = ["pending", "launched", "failed"] as const;
export type ResidentLaunchState = (typeof RESIDENT_LAUNCH_STATES)[number];

/**
 * The persona text a run launched with, so a later Persona edit never reaches it. A run whose
 * profile names no Persona stores `null` in its place.
 */
export const ResidentPersonaSnapshotSchema = z.object({
  personaId: z.string(),
  name: z.string(),
  guidanceMarkdown: z.string(),
});
export type ResidentPersonaSnapshot = z.infer<typeof ResidentPersonaSnapshotSchema>;

/**
 * The session-control grant a run received from its desktop Launch click, as recorded in
 * `resident_runs`. Every field is null on a run that was never granted, including every run from
 * before this record existed.
 *
 * `authorizedAt` is written when the daemon consumed the click; the other three are the grant's
 * identity as it stood when the Registry applied it. After a daemon restart the grant is applied
 * again only when all four are set and the restored session's conversation, working directory,
 * work episode and task all still match. The process id, the one part of the Registry's identity a
 * restart necessarily changes, is the only part not recorded.
 */
export type ResidentControlSurface = "desktop" | "cli";

export interface ResidentRunControl {
  authorizedAt: number | null;
  conversationId: string | null;
  cwd: string | null;
  episodeId: string | null;
}

/** A resident run: the durable identity of one launch. */
export interface ResidentRun extends ResidentLoopStatus {
  /** Mission-owned cwd awaiting cleanup; null for repository runs or after removal. */
  workspaceDir: string | null;
  id: string;
  profileId: string;
  /** The revision this run pinned. A live run reads its settings only from here. */
  profileRevision: number;
  /** Reserved before the task exists, so a crash between the two is recoverable. */
  taskId: string;
  launchRequestId: string;
  launchState: ResidentLaunchState;
  launchError: string | null;
  persona: ResidentPersonaSnapshot | null;
  runInstructions: string;
  /** The pinned revision's body. */
  settings: ResidentProfileRevision;
  /** The session-control grant its Launch click gave it, if any. */
  control: ResidentRunControl;
  /**
   * Which surface granted `control`: a desktop Launch click or `mctl resident start
   * --control-sessions`. Present only on a run whose grant was authorized. A grant recorded
   * before the surface was kept reads as `desktop`, the only surface that existed.
   */
  controlSurface?: ResidentControlSurface;
  /**
   * Which execution it launched on. A `fallback` run's `settings` are already the fallback's
   * (`residentFallbackSettings`), so a reader of `settings.execution` sees what actually runs.
   */
  executionSlot: ResidentExecutionSlot;
  /** Why a fallback run is on its fallback, in a few words for its chip; null on its primary. */
  fallbackReason: string | null;
  /** A failed automatic handoff on the primary, until an answer or replacement. */
  fallbackProblem?: string;
  /**
   * When the primary reported its usage limit, for a run that moved to its fallback because of it;
   * null otherwise. Its return waits while no usage reading newer than this says the window reset.
   */
  usageExhaustedAt: number | null;
  createdAt: number;
  endedAt: number | null;
}

/**
 * The pinned-revision sections a live run's summary carries to the browser: the ones a board,
 * Console or dock surface draws from. A registry like `RESIDENT_PROFILE_SECTIONS`, extended the
 * same way - a later phase that shows its pinned settings in the browser (the loop's state in
 * the Console band) appends its section id here in one line. `authority` is here so the band
 * and the dock know whether a run asks for session control; the grant itself is the session's.
 *
 * Everything not listed stays on the daemon, which reads a run's whole pinned revision through
 * `ResidentStore.revision`. That keeps the profile instructions, the Persona id, the execution
 * and workspace choices, and every section a later phase adds for the daemon alone (skills, MCP
 * servers) off this event, which is re-sent on every launch-state change of every live run.
 */
export const RESIDENT_RUN_SUMMARY_SECTIONS = ["identity", "board", "authority", "loop", "schedule"] as const satisfies readonly ResidentProfileSectionId[];
export type ResidentRunSummarySectionId = (typeof RESIDENT_RUN_SUMMARY_SECTIONS)[number];

/** The pinned revision as a run summary carries it: only `RESIDENT_RUN_SUMMARY_SECTIONS`. */
export type ResidentRunSummarySettings = Pick<ResidentProfileRevision, ResidentRunSummarySectionId>;

/**
 * A live run as the `residentRuns` SSE collection carries it: what the browser needs to join a
 * session to its run and draw it - the pinned revision's settings, projected to the sections
 * the browser draws - without the persona text, run instructions or launch input, which no
 * board surface reads.
 *
 * Only open runs (not ended, not failed) are in the collection, so it is bounded by the
 * residents actually running: each holds a live, non-terminal `resident` task.
 */
export interface ResidentRunSummary extends ResidentLoopStatus {
  compaction: { betweenIterations: boolean; nativeBackstop: boolean };
  id: string;
  profileId: string;
  profileRevision: number;
  taskId: string;
  launchState: Exclude<ResidentLaunchState, "failed">;
  /** Null when the run launched without a Persona. */
  personaName: string | null;
  /** The pinned revision's `RESIDENT_RUN_SUMMARY_SECTIONS`, never the profile's current one. */
  settings: ResidentRunSummarySettings;
  /** Which execution it runs on; see `ResidentRun.executionSlot`. */
  executionSlot: ResidentExecutionSlot;
  /**
   * What a fallback run runs on and why, for its Fallback chip; null on its primary. The model
   * is the fallback's chosen one, null for its harness's default.
   */
  fallback: { agent: ResidentAgent; model: string | null; reason: string | null } | null;
  fallbackProblem?: string;
  createdAt: number;
}

/** The launch request id Restart on new profile uses: one replacement per replaced run. */
/**
 * A restart's optional body: the profile revision the operator armed it for. When given, the
 * restart is refused unless that is the revision it would launch, so a save that lands between
 * the click and the restart never starts a replacement on a revision nobody chose.
 */
export const ResidentRestartRequestSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});
export type ResidentRestartRequest = z.infer<typeof ResidentRestartRequestSchema>;

const RESIDENT_RESTART_REQUEST_PREFIX = "resident-restart:";

/**
 * Whether a caller-chosen launch request id takes the restart route's own prefix. Only that route
 * builds one: a replacement's request id carries the replaced run's Remote Control into it (Phase 6),
 * so every launch schema a caller fills in refuses it.
 */
export function isResidentRestartRequestId(requestId: string): boolean {
  return requestId.startsWith(RESIDENT_RESTART_REQUEST_PREFIX);
}

export const RESIDENT_RESTART_REQUEST_ID_REFUSAL = "This request ID is reserved for profile restarts.";

export function residentRestartRequestId(runId: string): string {
  return `${RESIDENT_RESTART_REQUEST_PREFIX}${runId}`;
}

/** The run a Restart on new profile replaced, read back from its replacement's request id; else null. */
export function residentRestartedRunId(requestId: string): string | null {
  return requestId.startsWith(RESIDENT_RESTART_REQUEST_PREFIX) ? requestId.slice(RESIDENT_RESTART_REQUEST_PREFIX.length) || null : null;
}

/** Preserve the original key. Each retry names the reservation it follows. */
export function residentFallbackRequestId(runId: string, afterFailure?: string): string {
  return `resident-fallback:${runId}${afterFailure ? `:retry:${afterFailure}` : ""}`;
}

/** The original return key stays stable. A retry names the reservation it follows. */
export function residentReturnRequestId(runId: string, afterFailure?: string): string {
  return `resident-return:${runId}${afterFailure ? `:retry:${afterFailure}` : ""}`;
}

/** The pause reason a run ended by its move to the fallback, or back, records. Never reworded. */
export const RESIDENT_FALLBACK_PAUSE_REASON = "Moved to its fallback";
export const RESIDENT_RETURN_PAUSE_REASON = "Returned to its primary";

/**
 * The launch request id of the run that replaces one whose session exited unexpectedly and
 * could not be reopened. Derived from the replaced run, so recovery interrupted at any point
 * relaunches at most once.
 */
export function residentRecoveryRequestId(runId: string): string {
  return `resident-recover:${runId}`;
}

/** Project a pinned revision to the sections a run summary carries. */
export function residentRunSummarySettings(settings: ResidentProfileRevision): ResidentRunSummarySettings {
  const projected = Object.fromEntries(
    RESIDENT_RUN_SUMMARY_SECTIONS.map((id) => [id, settings[id]]),
  ) as ResidentRunSummarySettings;
  // A null zone means the daemon's own clock. Summaries are built on the daemon, so name that
  // zone here: a browser in another zone then evaluates the schedule on the clock that governs it.
  if (projected.schedule.timeZone === null) {
    const zone = runtimeTimeZone();
    if (zone) projected.schedule = { ...projected.schedule, timeZone: zone };
  }
  return projected;
}

/** The IANA zone this runtime's local clock follows, or null when the runtime cannot say. */
function runtimeTimeZone(): string | null {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
}

/** The wire summary of a run, or null when the run is not live and leaves the collection. */
export function residentRunSummary(run: ResidentRun): ResidentRunSummary | null {
  if (run.endedAt !== null || run.launchState === "failed") return null;
  return {
    id: run.id,
    profileId: run.profileId,
    profileRevision: run.profileRevision,
    taskId: run.taskId,
    launchState: run.launchState,
    personaName: run.persona?.name ?? null,
    compaction: HARNESS_CAPABILITIES[run.settings.execution.agent].residentCompaction!,
    loopState: run.loopState, iteration: run.iteration, lastSeq: run.lastSeq,
    nextWakeAt: run.nextWakeAt, consumedGeneration: run.consumedGeneration,
    pauseReason: run.pauseReason, wakeReason: run.wakeReason, runRequestedAt: run.runRequestedAt,
    settings: residentRunSummarySettings(run.settings),
    executionSlot: run.executionSlot,
    ...(run.fallbackProblem && { fallbackProblem: run.fallbackProblem }),
    fallback: run.executionSlot === "fallback"
      ? { agent: run.settings.execution.agent, model: run.settings.execution.model, reason: run.fallbackReason }
      : null,
    createdAt: run.createdAt,
  };
}

/**
 * A launch request. `requestId` makes it idempotent: a repeated click, a lost response or two
 * racing requests with the same id produce one run, one task and one SDK dispatch.
 */
export const LaunchResidentSchema = z
  .object({
    repoRoot: ResidentRepoPathSchema.nullable().default(null),
    /** Secondary repositories for this run; each gets its own worktree beside the primary's. */
    additionalRepoRoots: ResidentAdditionalReposSchema.optional(),
    instructions: z.string().max(RESIDENT_LIMITS.runInstructionsLength).optional(),
    requestId: z
      .string()
      .min(1)
      .max(RESIDENT_LIMITS.requestIdLength)
      .regex(/^[A-Za-z0-9._:-]+$/, "request id must be a token"),
    /**
     * When the daemon answers. `settled` (the default) waits for the session to start or fail.
     * `accepted` answers once the run's task exists - or the launch failed before it could - so
     * a launch surface can close as quickly as a task dispatch; a still-starting run answers
     * `pending` with `accepted`, and its later outcome surfaces on its task. Not part of the
     * launch input: a replay may ask either way and still names the same launch.
     */
    answerWhen: z.enum(["accepted", "settled"]).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const problem = residentRepoSetProblem(value.repoRoot, value.additionalRepoRoots ?? []);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["additionalRepoRoots"], message: problem });
  });
export type LaunchResident = z.infer<typeof LaunchResidentSchema>;

/**
 * The version of the normalized launch input stored on a run. A later phase that adds a
 * launch field bumps this and gives the field a default in `ResidentLaunchInputSchema`, so a
 * run recorded at an older version still compares correctly.
 */
export const RESIDENT_LAUNCH_INPUT_VERSION = 3;

/**
 * The normalized launch input, as stored in `resident_runs.launch_input`: the parsed request
 * without `requestId`, with the repository resolved to its real path and the run
 * instructions as stored. Every field a later version adds carries a default.
 */
export const ResidentLaunchInputSchema = z.object({
  version: z.number().int().positive(),
  repoRoot: z.string().nullable(),
  /** Version 3: the attached repositories, each resolved to its real path, in request order. */
  additionalRepoRoots: z.array(z.string()).default([]),
  instructions: z.string().default(""),
});
export type ResidentLaunchInput = z.infer<typeof ResidentLaunchInputSchema>;

/** Run instructions as stored: trimmed, so whitespace alone never makes two requests differ. */
export function normalizeRunInstructions(instructions: string | undefined): string {
  return instructions?.trim() ?? "";
}

/** Build the current-version normalized input from a request whose repository is resolved. */
export function residentLaunchInput(
  resolvedRepoRoot: string | null,
  instructions: string | undefined,
  resolvedAdditionalRepoRoots: readonly string[] = [],
): ResidentLaunchInput {
  return {
    version: RESIDENT_LAUNCH_INPUT_VERSION,
    repoRoot: resolvedRepoRoot,
    additionalRepoRoots: [...resolvedAdditionalRepoRoots],
    instructions: normalizeRunInstructions(instructions),
  };
}

/** Canonical JSON: sorted keys at every level, so equal inputs serialize to equal bytes. */
export function canonicalResidentJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.keys(input as Record<string, unknown>)
          .sort()
          .map((key) => [key, sort((input as Record<string, unknown>)[key])]),
      );
    }
    return input;
  };
  return JSON.stringify(sort(value));
}

/**
 * Re-read a stored input through the current schema and restate it at the current version,
 * or null when it cannot be read. The comparison is then over meaning, not over the version
 * that happened to write it.
 */
export function normalizeStoredLaunchInput(raw: unknown): ResidentLaunchInput | null {
  const parsed = ResidentLaunchInputSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { ...parsed.data, version: RESIDENT_LAUNCH_INPUT_VERSION };
}

/** Whether a replayed request asks for exactly what the stored run recorded. */
export function launchInputsMatch(stored: unknown, request: ResidentLaunchInput): boolean {
  const normalized = normalizeStoredLaunchInput(stored);
  if (!normalized) return false;
  return canonicalResidentJson(normalized) === canonicalResidentJson({
    ...request,
    version: RESIDENT_LAUNCH_INPUT_VERSION,
  });
}

/** The opening turn of a Phase 1 resident: its role arrives as standing instructions. */
export const RESIDENT_OPENING_TURN = "Begin your standing task.";
/** What a resident whose loop is off is told in its opening turn, and why it may not pace itself. */
export const RESIDENT_LOOP_OFF_NOTICE = "Your loop is off: after this turn you act only when the operator messages you, answers one of your questions or resolves a review. No loop prompt will wake you.";
/** The refusal `schedule_next_iteration` and Run now give a resident whose loop is off. */
export const RESIDENT_LOOP_OFF_REFUSAL = "Your loop is off: you act only when the operator messages you, so there is no next iteration to schedule. Finish this turn with what you have; the operator's next message wakes you.";
/** The opening turn a launch sends: the loop-off notice rides on it when the loop is off. */
export function residentOpeningTurn(loop: { enabled?: boolean }): string {
  return residentLoops(loop) ? RESIDENT_OPENING_TURN : `${RESIDENT_OPENING_TURN} ${RESIDENT_LOOP_OFF_NOTICE}`;
}

/**
 * What a launch answered. One union for the route, the browser helper and the tests, so a
 * replay and a first launch are read the same way.
 */
export type ResidentLaunchResult =
  | { state: "launched"; run: ResidentRun; taskId: string }
  /**
   * Still starting. `accepted` says whether the run's task exists yet: once it does, a launch
   * surface may close, because how the startup ends is recorded on that task. Before it does,
   * a failure would have no task to show on, so the launch is still the surface's to replay.
   */
  | { state: "pending"; run: ResidentRun; accepted: boolean }
  | { state: "failed"; run: ResidentRun; error: string };

/**
 * The MCP part of the launch summary: whether the set is pinned, whether the harness defaults
 * ride along, and what is selected. `labels` names the selection in order when the caller can
 * resolve it (a custom server's name lives in the custom-server catalog, not the profile);
 * otherwise it is counted. Importing all native sources says plainly that the set is not pinned,
 * and names only the custom servers, because a selected global server loads natively anyway.
 */
export function residentMcpSummary(mcp: ResidentMcpSection, labels?: readonly string[], agent?: ResidentAgent): string {
  const resolved = labels && labels.length === mcp.selected.length ? labels : null;
  if (mcp.nativeSources === "all") {
    // oxlint-disable-next-line repository/agent-comparison -- This summary describes a Claude-only setting in the resident schema.
    const base = `MCP: all native sources (not pinned)${agent === "claude" && mcp.disableClaudeAiConnectors ? ", claude.ai connectors off" : ""}`;
    const custom = mcp.selected.flatMap((ref, at) => (ref.source === "custom" ? [at] : []));
    if (custom.length === 0) return base;
    return `${base} + ${resolved ? custom.map((at) => resolved[at]).join(", ") : `${custom.length} custom`}`;
  }
  const count = mcp.selected.length;
  const named = resolved ? resolved.join(", ") : `${count} selected`;
  if (mcp.inheritDefaults) return count === 0 ? "MCP: defaults" : `MCP: defaults + ${named}`;
  return count === 0 ? "MCP: Mission only" : `MCP: only ${named}`;
}

/**
 * How a resident profile's stored model choice reads in summaries and previews: a Claude family
 * alias is shown as following the latest (`Sonnet (latest)`), while a pinned model id stays
 * verbatim. Null stays null so each surface keeps its own default wording.
 */
export function residentModelDisplay(model: string | null): string | null {
  if (model === null) return null;
  return isClaudeModelFamily(model) ? modelLabel(model) : model;
}

/**
 * A short, human summary of what a launch will carry, for Dispatch's read-only line.
 * `personaName` is null when the profile's Persona cannot be found; a profile naming none says so.
 */
export function residentLaunchSummary(
  settings: ResidentProfileRevision,
  personaName: string | null,
  agentLabel: string,
  mcpLabels?: readonly string[],
): string {
  const parts = [
    settings.persona.personaId === "" ? "no persona" : personaName ? `persona ${personaName}` : "persona missing",
    settings.instructions.markdown.trim() ? "profile instructions" : "no profile instructions",
    residentLoops(settings.loop) ? `loop every ${residentCadenceLabel(settings.loop.delaySeconds)}` : "on call: acts only when you message it",
    agentLabel,
    residentModelDisplay(settings.execution.model) ?? "default model",
    settings.execution.effort ? `${settings.execution.effort} effort` : "default effort",
    residentMcpSummary(settings.mcp, mcpLabels, settings.execution.agent),
    settings.authority.inspectOtherSessions ? "inspection: read-only" : settings.authority.controlOtherSessions ? "control: on" : "control: off",
  ];
  return parts.join(" · ");
}

/** A run whose recorded grant is complete enough to be applied again after a restart. */
export function residentRunControlRecorded(control: ResidentRunControl): boolean {
  return control.authorizedAt !== null && control.conversationId !== null
    && control.cwd !== null && control.episodeId !== null;
}

/** No grant recorded: what every run starts with, and what turning control off returns it to. */
export const RESIDENT_RUN_NO_CONTROL: ResidentRunControl = Object.freeze({
  authorizedAt: null,
  conversationId: null,
  cwd: null,
  episodeId: null,
});
