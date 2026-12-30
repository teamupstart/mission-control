import { createContext, useContext } from "react";
import {
  agentDisplayName,
  agentNameColor,
  agentNameLabel,
  agentNamePair,
  sessionDisplayNameInput,
  type ResidentNameSource,
} from "@shared/display-name.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import type { ResidentMarkerColorId } from "@shared/residents.ts";
import type { Session } from "@shared/types.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";

/**
 * The live resident runs, provided once by App, so every surface that names an agent joins a
 * session to its resident the same way.
 */
export const ResidentNamesContext = createContext<readonly ResidentNameSource[]>([]);

/** A name as a surface draws it: the text, and the board colour it is drawn in, if any. */
export interface AgentNameView {
  isReferenceName?: true;
  name: string;
  colorId: ResidentMarkerColorId | null;
  /**
   * The name the operator says to address the agent, drawn beside `name` rather than in its place.
   * Set only by `agentNamePairView`, for a surface that prints both.
   */
  callSign?: string;
}

export type NamedSession = Pick<Session, "name"> & {
  task?: Pick<NonNullable<Session["task"]>, "id" | "title" | "kind" | "callSign"> | null;
};

/**
 * The name one surface prints for a session: `agentDisplayName`, in a resident's board colour
 * when a resident name won. `spokenNames` is the `voice` flag: off, a call sign or reference
 * name does not name the agent.
 */
export function agentNameView(
  session: NamedSession,
  runs: readonly ResidentNameSource[],
  spokenNames = false,
): AgentNameView {
  const input = sessionDisplayNameInput(session, runs, spokenNames);
  const display = agentDisplayName(input);
  return { ...(display.source === "reference-name" && { isReferenceName: true }), name: agentNameLabel(display), colorId: agentNameColor(input, display) };
}

/**
 * `agentNameView` for a surface that prints the title and the spoken name together: `name` never
 * gives way to a call sign or reference name, which ride in `callSign` instead. With `voice` off
 * there is no `callSign`.
 */
export function agentNamePairView(
  session: NamedSession,
  runs: readonly ResidentNameSource[],
  spokenNames = false,
): AgentNameView {
  const input = sessionDisplayNameInput(session, runs, spokenNames);
  const { display, spoken } = agentNamePair(input);
  return { name: display.name, colorId: agentNameColor(input, display), ...(spoken && { callSign: spoken }) };
}

/** `agentNameView` for a component, from the `voice` flag and `ResidentNamesContext`. */
export function useAgentName(session: NamedSession): AgentNameView {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  return agentNameView(session, runs, spokenNames);
}

/**
 * Whether cards show each control's spoken form. Off until the voice plan turns it on; every
 * `SpokenHint` reads it, so turning it on is one provider.
 */
export const VoiceHintsContext = createContext(false);

/**
 * The wake word Always-on speech needs, from the voice state, or undefined. It is there while voice is
 * muted too. Every example of speech that names an agent reads it, so a hint never teaches a phrase that
 * would not be heard once voice listens.
 */
export const WakeWordHintContext = createContext<string | undefined>(undefined);
