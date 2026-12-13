import { getStandingInstructions } from "../db.ts";

/**
 * What a session was sent at launch, for a resume to install again - or `""`.
 *
 * Only an out-of-band delivery is replayed. A session whose harness had no such channel
 * received its standing instructions as turn-one prose, which is already in the transcript
 * the resume reopens; re-sending it would be a second copy of a rule the operator wrote
 * once. The text is the launch's snapshot, never the rules as they read now: an edit since
 * then is the next launch's to deliver.
 */
export function standingInstructionsForResume(noteKey: string): string {
  const snapshot = getStandingInstructions(noteKey);
  if (!snapshot || snapshot.mechanism === "prompt-prefix" || snapshot.mechanism === "none") {
    return "";
  }
  return snapshot.text;
}
