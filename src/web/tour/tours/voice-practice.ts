import { assertTourDefinition, type TourDefinition, type TourStep } from "../contracts.ts";
import { assertTourContentStages, tourStageContent } from "../content.ts";

/**
 * Voice practice's steps, in order. The practice page (`VoicePracticePage`) runs them itself;
 * this definition exists so the catalog counts them, the authored copy is held to them, and the
 * tour can sit in `TOUR_DEFINITIONS` beside the spotlight tours. The engine never drives it:
 * a page tour's Start opens its page (`TourEntry.page`).
 */
export const VOICE_PRACTICE_STEPS = [
  "address",
  "cancel",
  "focus",
  "reply",
  "resend",
  "heard",
  "separator",
  "question",
  "settings",
] as const;
export type VoicePracticeStepId = (typeof VOICE_PRACTICE_STEPS)[number];

const STEPS: readonly TourStep<never, never>[] = VOICE_PRACTICE_STEPS.map((id) => ({
  id,
  ...tourStageContent("voice-practice", id),
  targets: [],
  centered: true,
}));

const CONTENT = assertTourContentStages("voice-practice", STEPS);

export const VOICE_PRACTICE_TOUR: TourDefinition<never, never> = assertTourDefinition({
  id: "voice-practice",
  title: CONTENT.title,
  steps: STEPS,
  documentFlags: [],
  stopping: { title: "Closing voice practice…", description: "Closing the practice agents." },
  runtimeKey: () => "",
});
