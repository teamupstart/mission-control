import { z } from "zod";
import { EnvSchema } from "../protocol.ts";
import { WORKFLOW_IMAGE_LIMITS, WORKFLOW_LIMITS, WORKFLOW_TEXT_EVIDENCE_LIMITS } from "../workflow.ts";

export const V2_SUBMIT_LIMITS = {
  summaryChars: 20_000,
  /** More items than can be kept, so an oversized list is reported per item instead of refused. */
  items: 2 * (WORKFLOW_IMAGE_LIMITS.maxCount + WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount),
  /** Output past this is cut by the tool, before the daemon shortens it to one text's limit. */
  outputChars: 1_000_000,
  bodyBytes: 32 * 1_024 * 1_024,
  noteChars: 4_000,
} as const;

/**
 * One item of `submit_work`. Only the shape is checked here: a caption that is too long is cut and a
 * path that can't be read is reported back, because evidence never makes a submission fail.
 */
export const V2EvidenceItemSchema = z.object({
  path: z.string().optional()
    .describe("A file in one of the task's checkouts: relative to it, or absolute."),
  repo: z.string().optional()
    .describe("Which repository a relative path is in, such as repo-02. Leave out for the main one."),
  command: z.string().optional().describe("A command you ran. Give its exitCode and output too."),
  exitCode: z.number().int().optional(),
  output: z.string().optional(),
  caption: z.string().optional().describe("What this shows, in one or two sentences."),
});
export type V2EvidenceItem = z.infer<typeof V2EvidenceItemSchema>;

export const SubmitWorkInputSchema = z.object({
  summary: z.string().trim().min(1)
    .describe("What you did, what you checked, and anything you couldn't do. Judges read it."),
  evidence: z.array(V2EvidenceItemSchema).max(V2_SUBMIT_LIMITS.items).optional()
    .describe("Files, screenshots and command output that show the work is right."),
});
export type SubmitWorkInput = z.infer<typeof SubmitWorkInputSchema>;

/** What the tool adds: the environment that says which session is calling. */
export const McpSubmitWorkSchema = SubmitWorkInputSchema.extend({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
});

/** One line of the reply for each item, in the order they were given. */
export interface SubmittedEvidenceItem {
  item: string;
  attached: boolean;
  /** Why it wasn't attached, or what was changed about it. */
  note?: string;
}

export interface SubmitWorkReply {
  /** What happened, for the session to act on. */
  message: string;
  runId: string | null;
  round: number | null;
  evidence: SubmittedEvidenceItem[];
  /** Findings that were waiting to be typed. The session gets them here instead. */
  findings?: string;
}

const requestId = z.string().min(1).max(200);
const note = z.string().trim().max(V2_SUBMIT_LIMITS.noteChars);

export const V2SubmitActionSchema = z.object({ requestId }).strict();
export const V2StopActionSchema = z.object({ requestId }).strict();
export const V2SkipStepActionSchema = z.object({ requestId }).strict();
export const V2StartActionSchema = z.object({ requestId }).strict();
export const V2RoundsActionSchema = z.object({
  requestId,
  rounds: z.number().int().min(1).max(WORKFLOW_LIMITS.repairRoundsMax),
  note: note.optional(),
}).strict();
export const V2MembersActionSchema = z.object({
  requestId,
  nodeId: z.string().min(1).max(200),
  on: z.boolean(),
}).strict();
export const V2FeedbackActionSchema = z.object({
  requestId,
  nodeId: z.string().min(1).max(200),
  /** Empty removes it. */
  feedback: note,
}).strict();
