import { closeSync, constants, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  COPILOT_LEARNER_FILE,
  COPILOT_LEARNER_SCHEMA_VERSION,
  CopilotLearnerSchema,
  type CopilotFeature,
  type CopilotLearner,
} from "@shared/copilot.ts";
import { ensureResidentState, readResidentStateFile, residentStateDir } from "../residents/state.ts";
import { builtinResidentProfileId } from "../residents/builtin-residents.ts";

/**
 * Copilot's learner record (C8 in `docs/plans/copilot/phased-plan.md`):
 * `$RESIDENT_STATE_DIR/copilot-learner.json`, validated by `CopilotLearnerSchema`.
 *
 * This module is its only daemon writer. Every write is validated and atomic: the new record is
 * written to a fresh temporary file in the same folder, synced, then renamed over the old one, so
 * a reader sees the old record or the new one, never half of either. Every read validates too,
 * because the folder is also Copilot's own: a file that does not parse reads as an empty record,
 * logs one warning, and is reported as `repair` so the console can offer Reset. Nothing here
 * overwrites a malformed file; only Reset state clears it.
 */

const PROFILE_ID = builtinResidentProfileId("copilot");

export type CopilotLearnerRead =
  | { status: "ok"; learner: CopilotLearner; exists: boolean }
  | { status: "repair"; learner: CopilotLearner; exists: true };

/** A record with nothing in it, begun at `at`. */
export function emptyCopilotLearner(at: number): CopilotLearner {
  return {
    schemaVersion: COPILOT_LEARNER_SCHEMA_VERSION,
    createdAt: at,
    lessons: [],
    tips: [],
    featuresUsed: {},
    preferences: {},
    previewFlagsSeen: {},
    connectorGrants: [],
  };
}

/** The learner record's path, for docs and tests. Reads and writes go through the owned-folder helpers. */
export function copilotLearnerPath(profileId = PROFILE_ID): string {
  return join(residentStateDir(profileId), COPILOT_LEARNER_FILE);
}

/** The content last warned about, so a malformed file logs once rather than on every read. */
let warnedAbout: string | null = null;

function missing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ((error as { cause?: NodeJS.ErrnoException })?.cause?.code);
  return code === "ENOENT" || message === "State directory is missing" || /ENOENT|no such file/i.test(message);
}

/** Read and validate the record. A missing file is an empty record; a malformed one is `repair`. */
export function readCopilotLearner(now = Date.now(), profileId = PROFILE_ID): CopilotLearnerRead {
  let text: string;
  try {
    text = readResidentStateFile(profileId, COPILOT_LEARNER_FILE);
  } catch (error) {
    if (missing(error)) return { status: "ok", learner: emptyCopilotLearner(now), exists: false };
    return malformed(`it could not be read (${error instanceof Error ? error.message : String(error)})`, String(error), now);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return malformed("it is not JSON", text, now);
  }
  const parsed = CopilotLearnerSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return malformed(`${issue ? `${issue.path.join(".") || "record"}: ${issue.message}` : "it does not match the schema"}`, text, now);
  }
  warnedAbout = null;
  return { status: "ok", learner: parsed.data, exists: true };
}

function malformed(why: string, content: string, now: number): CopilotLearnerRead {
  if (warnedAbout !== content) {
    warnedAbout = content;
    console.warn(`[copilot] the learner record is malformed, so it reads as empty until it is reset: ${why}`);
  }
  return { status: "repair", learner: emptyCopilotLearner(now), exists: true };
}

/** Validate and write the record atomically: a fresh temporary file, synced, then renamed into place. */
/** The largest record the writer keeps: the state reader refuses a file over 256 KiB. */
export const COPILOT_LEARNER_MAX_BYTES = 256 * 1024;

export function writeCopilotLearner(learner: CopilotLearner, profileId = PROFILE_ID): CopilotLearner {
  const valid = CopilotLearnerSchema.parse(learner);
  const text = `${JSON.stringify(valid, null, 2)}\n`;
  // Never write what the reader would refuse: it reads state files up to 256 KiB.
  if (Buffer.byteLength(text) > COPILOT_LEARNER_MAX_BYTES) throw new Error(`The learner record would exceed ${COPILOT_LEARNER_MAX_BYTES} bytes, so it was not written.`);
  const directory = ensureResidentState(profileId);
  const temporary = join(directory, `.${COPILOT_LEARNER_FILE}.${randomUUID()}.tmp`);
  // Exclusive and no-follow: a name planted in the folder is never written through.
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    // A short write must never be renamed over the record: write every byte before the sync.
    const bytes = Buffer.from(text);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(temporary); } catch { /* already gone */ }
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(temporary, join(directory, COPILOT_LEARNER_FILE));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* already gone */ }
    throw error;
  }
  return valid;
}

export type CopilotLearnerUpdate =
  | { ok: true; learner: CopilotLearner; changed: boolean }
  | { ok: false; error: "repair" };

/**
 * Read, change and write the record in one synchronous step, so no other write interleaves. A new
 * record starts from `seed` (the feature uses the daemon's records already show). `mutate` returns
 * the next record, or null to change nothing. A malformed file is left alone and reported.
 */
export function updateCopilotLearner(
  mutate: (learner: CopilotLearner) => CopilotLearner | null,
  options: { now?: number; profileId?: string; seed?: (learner: CopilotLearner) => CopilotLearner } = {},
): CopilotLearnerUpdate {
  const now = options.now ?? Date.now();
  const profileId = options.profileId ?? PROFILE_ID;
  const read = readCopilotLearner(now, profileId);
  if (read.status === "repair") return { ok: false, error: "repair" };
  const base = read.exists || !options.seed ? read.learner : options.seed(read.learner);
  const next = mutate(base);
  if (next === null) {
    if (read.exists || base === read.learner) return { ok: true, learner: base, changed: false };
    return { ok: true, learner: writeCopilotLearner(base, profileId), changed: true };
  }
  return { ok: true, learner: writeCopilotLearner(next, profileId), changed: true };
}

/** Count one use of `feature` at `at` (first and last seen, and how many). Never content. */
export function withFeatureUse(learner: CopilotLearner, feature: CopilotFeature, at: number, count = 1): CopilotLearner {
  const current = learner.featuresUsed[feature];
  return {
    ...learner,
    featuresUsed: {
      ...learner.featuresUsed,
      [feature]: current
        ? { ...current, firstAt: Math.min(current.firstAt, at), lastAt: Math.max(current.lastAt, at), count: current.count + count }
        : { firstAt: at, lastAt: at, count },
    },
  };
}
