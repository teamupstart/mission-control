import { personaDescriptionFromMarkdown, personaNameFromMarkdown, type Persona } from "@shared/workflow.ts";
import {
  BUILTIN_RESIDENT_PROFILE_ID_PREFIX,
  RESIDENT_LIMITS,
  NewResidentProfileSettingsSchema,
  type ResidentProfileRevision,
  type ResidentProfileRevisionInput,
} from "@shared/residents.ts";
import { BUILTIN_PERSONAS, builtinPersonaId } from "../workflows/builtin-personas.ts";
import { BUILTIN_RESIDENT_SOURCES } from "./builtin-residents.generated.ts";

/**
 * The resident profiles that ship with the application.
 *
 * Unlike a built-in Persona, a built-in resident IS a row. A run reads its settings by joining
 * `resident_profile_revisions` on the revision it pinned, and a pinned revision must keep
 * reading exactly what it launched with after an upgrade replaces the shipped copy. So
 * `reconcileBuiltinResidentProfiles` (in `store.ts`) writes each entry here at daemon start,
 * and appends a new revision whenever this build's settings differ from the current one. The
 * old revision stays in the table for every run that pinned it, and **Restart on new profile**
 * is how a running built-in adopts the upgrade.
 *
 * What the row never becomes is operator data: the store refuses every edit and archive of a
 * `builtin:` id, settings snapshots leave it out, and restore never archives it. Customizing one
 * is **Duplicate to edit**, which makes an ordinary profile.
 *
 * A built-in's role comes from one of two places, never both:
 * - A document, `residents/<slug>.md`, whose exact bytes are the instructions. Its first heading
 *   is the name and the paragraph under it the description.
 * - A shipped Persona, named by `persona` here. The built-in has no document and ships with empty
 *   instructions, so its role is the Persona's guidance and whatever a duplicate's owner writes is
 *   added after it. The Persona's name and description are the built-in's.
 *
 * Every other setting is stated here, beside the slug it belongs to. The slug is the durable half
 * of the profile id either way. A document with no entry here, an entry with neither a document
 * nor a Persona, an entry with both, or a Persona this build does not ship, fails at load.
 */
export interface BuiltinResident {
  id: string;
  settings: ResidentProfileRevision;
}

/** Everything a built-in states besides its role. Sections omitted take schema defaults. */
type BuiltinResidentSettings = Omit<ResidentProfileRevisionInput, "identity" | "persona" | "instructions"> & {
  identity?: Pick<ResidentProfileRevisionInput["identity"], "referenceName">;
  /** The slug of the shipped Persona (`personas/<slug>.md`) that is this built-in's role. */
  persona?: string;
  /**
   * A system resident (C1): the daemon launches and relaunches it, the operator customizes it
   * through overrides, and it stays off the drawer, the dock and the Board. Written into the
   * revision's identity, where `isSystemResident` reads it; no request can set it.
   */
  system?: true;
};

/**
 * Copilot's daily wake (`docs/copilot.md#the-daily-wake`). A wake only suggests: Mission Control
 * refuses every tool that speaks, shows or acts on a wake turn, and lets `copilot_record_learning`
 * record only the `pendingTip` rewrite. When no tip is pending there is nothing to rewrite, so the
 * wake records nothing.
 */
export const COPILOT_WAKE_PROMPT = [
  "This is your daily wake. You may only suggest: do not speak, show, change or create anything.",
  "1. Call copilot_get_learner. If pendingTip is null, reply with one short line saying there is nothing to suggest today, and end the turn.",
  "2. Otherwise call copilot_get_achievements (it may be refused; carry on without it) and read featuresUsed, the lessons and the preferences.",
  "3. Call copilot_record_learning with kind pendingTip, the pending tip's ruleId, and text: one personalized suggestion of at most 280 characters, about the same feature as the pending tip, that fits what the person already uses and their teaching level. Do not repeat anything that is learned or dismissed.",
  "4. Reply with one short line saying the suggestion is ready, and end the turn.",
].join("\n");

/** Copilot's fallback model: GPT Terra, as the shipped Codex catalog names it (`src/shared/model.ts`). */
export const COPILOT_FALLBACK_MODEL = "gpt-5.6-terra";

// Keep the primary's extra-high effort on Codex. Terra has pricing for the residents
// whose loop tracks spend.
const SONNET_EXTRA_HIGH_EXECUTION: ResidentProfileRevision["execution"] = {
  agent: "claude",
  model: "claude-sonnet-5-5",
  effort: "xhigh",
  fallback: {
    agent: "codex",
    model: "gpt-6.1-terra",
    effort: "xhigh",
    triggers: ["provider-exhausted"],
    returnPolicy: "next-wake",
  },
};

const BUILTIN_RESIDENT_SETTINGS: Record<string, BuiltinResidentSettings> = {
  copilot: {
    // Mission Control's guide (`docs/copilot.md`). Its role is the Copilot Persona, and the
    // knowledge digest follows it in the standing instructions (`launch.ts`).
    persona: "copilot",
    identity: { referenceName: "Copilot" },
    system: true,
    // Sonnet 5.5 at medium effort, falling back to GPT Terra at medium effort when Claude Code is
    // missing, signed out or out of usage (R1.3). The fallback is read only while the
    // `resident-model-fallback` preview is on (`docs/residents.md#model-fallback-preview`).
    execution: {
      agent: "claude",
      model: "claude-sonnet-5-5",
      effort: "medium",
      fallback: {
        agent: "codex",
        model: COPILOT_FALLBACK_MODEL,
        effort: "medium",
        triggers: ["harness-unavailable", "provider-exhausted"],
        returnPolicy: "next-wake",
      },
    },
    // No connectors and no other MCP servers by default (R2.11): only Mission Control's own,
    // which a gate narrows to Copilot's tool list.
    mcp: { nativeSources: "pinned", inheritDefaults: false, selected: [] },
    // At most one wake a day: the delay bounds are not overridable, so this clamp holds.
    loop: {
      enabled: true,
      prompt: COPILOT_WAKE_PROMPT,
      delaySeconds: 86_400,
      minDelaySeconds: 86_400,
      maxDelaySeconds: 172_800,
      spendCapUsd: 10,
      iterationCap: 200,
    },
    // The daily wake comes inside these active hours; a message from you is never held.
    schedule: { enabled: true, days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00", timeZone: null },
    // Launched by the supervisor, never by a desktop click, so no grant could exist anyway.
    authority: { controlOtherSessions: false, inspectOtherSessions: false },
  },
  "bug-fix-inspector": {
    identity: { referenceName: "Bugfix" },
    mcp: { nativeSources: "pinned" },
    execution: SONNET_EXTRA_HIGH_EXECUTION,
    loop: { enabled: true, delaySeconds: 2700, minDelaySeconds: 2700, maxDelaySeconds: 2700, spendCapUsd: 20 },
    authority: { inspectOtherSessions: true },
  },
  "agent-shepherd": {
    identity: { referenceName: "Shepherd" },
    // Preserve this shipped profile’s existing server set when reconciling an upgrade.
    mcp: { nativeSources: "pinned" },
    execution: SONNET_EXTRA_HIGH_EXECUTION,
    board: { colorId: "amber", label: null, pin: true },
    loop: { enabled: true, spendCapUsd: 40 },
    // Its role is controlling other sessions. The grant is still only ever given by an
    // operator's desktop Launch click; see docs/residents.md#session-control.
    authority: { controlOtherSessions: true },
  },
  sidekick: {
    // The project manager on call. A duplicate starts with the Sidekick Persona and
    // can add its own instructions.
    persona: "sidekick",
    identity: { referenceName: "Sidekick" },
    // Claude loads the operator's native plugins and account connectors in normal use.
    mcp: { nativeSources: "all" },
    execution: SONNET_EXTRA_HIGH_EXECUTION,
    board: { colorId: "teal", label: null, pin: true },
    // On call: it runs its opening turn and then acts only when the operator talks to it. A
    // running Sidekick that launched on a loop keeps looping until Restart on new profile.
    loop: { enabled: false, spendCapUsd: 40 },
    // Like Agent Shepherd, the grant is only ever given by an operator's desktop Launch click.
    authority: { controlOtherSessions: true },
  },
};

/** The durable profile id of a shipped document. Append-only, like every built-in id. */
export function builtinResidentProfileId(slug: string): string {
  return `${BUILTIN_RESIDENT_PROFILE_ID_PREFIX}${slug}`;
}

export function builtinResidentsFrom(
  sources: readonly { slug: string; instructionsMarkdown: string }[],
  settings: Readonly<Record<string, BuiltinResidentSettings>>,
  personas: readonly Persona[] = BUILTIN_PERSONAS,
): BuiltinResident[] {
  const documents = new Map(sources.map((source) => [source.slug, source.instructionsMarkdown]));
  for (const slug of documents.keys()) {
    if (!settings[slug]) throw new Error(`residents/${slug}.md has no settings in builtin-residents.ts`);
  }
  return Object.entries(settings)
    .sort(([a], [b]) => a.localeCompare(b, "en-US"))
    .map(([slug, { persona: personaSlug, identity, system, ...rest }]) => {
      const document = documents.get(slug);
      if (personaSlug !== undefined && document !== undefined) {
        throw new Error(`built-in resident ${slug} names the Persona ${personaSlug} and also has residents/${slug}.md; choose one`);
      }
      const role = personaSlug === undefined
        ? fromDocument(slug, document)
        : fromPersona(slug, personaSlug, personas);
      const settings = NewResidentProfileSettingsSchema.parse({
        ...rest,
        identity: { ...identity, name: role.name, description: role.description },
        persona: { personaId: role.personaId },
        instructions: { markdown: role.instructions },
      });
      // After the parse: the request schema strips `system`, which only a shipped entry states.
      return {
        id: builtinResidentProfileId(slug),
        settings: system ? { ...settings, identity: { ...settings.identity, system: true } } : settings,
      };
    });
}

type BuiltinRole = { name: string; description: string; personaId: string; instructions: string };

function fromDocument(slug: string, document: string | undefined): BuiltinRole {
  if (document === undefined) throw new Error(`built-in resident settings name ${slug}, which has no residents/${slug}.md and no Persona`);
  return {
    name: personaNameFromMarkdown(document, slug),
    description: personaDescriptionFromMarkdown(document, RESIDENT_LIMITS.descriptionLength),
    personaId: "",
    instructions: document,
  };
}

function fromPersona(slug: string, personaSlug: string, personas: readonly Persona[]): BuiltinRole {
  const persona = personas.find((candidate) => candidate.id === builtinPersonaId(personaSlug));
  if (!persona) throw new Error(`built-in resident ${slug} names the Persona ${personaSlug}, which has no personas/${personaSlug}.md`);
  return { name: persona.name, description: persona.description, personaId: persona.id, instructions: "" };
}

export const BUILTIN_RESIDENTS: readonly BuiltinResident[] = builtinResidentsFrom(
  BUILTIN_RESIDENT_SOURCES,
  BUILTIN_RESIDENT_SETTINGS,
);

export function builtinResidentsForFallbackPreview(enabled: boolean): readonly BuiltinResident[] {
  if (!enabled) return BUILTIN_RESIDENTS;
  // Automatic handoffs require a pinned set so both harnesses can verify the same servers.
  return BUILTIN_RESIDENTS.map((profile) => profile.id === builtinResidentProfileId("sidekick")
    ? { ...profile, settings: { ...profile.settings, mcp: { ...profile.settings.mcp, nativeSources: "pinned" } } }
    : profile);
}
