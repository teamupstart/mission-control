import { z } from "zod";
import { isArchiveRepoSlot } from "./archives.ts";

/** A verified opening with changes beyond the commit containing the reviewed files. */
export type OpeningChanges = {
  reviewedCommitOid: string;
  openingTreeOid: string;
  mainMerge?: { changedFiles: number; conflicts: number };
};

/** One description of the review boundary for Runs and the publisher's PR note. */
export function unreviewedPushNote(opening: string, latest: string, changes?: OpeningChanges): string {
  if (changes) {
    const { reviewedCommitOid, mainMerge } = changes;
    const files = (n: number) => n === 1 ? "1 file" : `${n} files`;
    const merge = mainMerge
      ? ` The latest merge of main included ${files(mainMerge.changedFiles)} changed by main and ${files(mainMerge.conflicts)} with conflict resolutions.`
      : "";
    const later = opening === latest ? "" : ` Later pushes through ${latest.slice(0, 12)} are also unreviewed by Personas.`;
    return `The opening push ${opening.slice(0, 12)} included changes after ${reviewedCommitOid.slice(0, 12)} that are unreviewed by Personas.${merge}${later}`;
  }
  const through = opening === latest ? "" : ` through ${latest.slice(0, 12)}`;
  return `Changes after ${opening.slice(0, 12)}${through} are unreviewed by Personas.`;
}

export const PULL_REQUEST_WRITING_VERSION = 1;
export const PULL_REQUEST_WRITING_MAX_BYTES = 16 * 1024;
const encoder = new TextEncoder();
function hasBinaryCharacters(text: string): boolean {
  return [...text].some(char => {
    const code = char.charCodeAt(0);
    return (code < 32 && char !== "\t" && char !== "\n" && char !== "\r") || (code >= 127 && code <= 159);
  });
}
const loneSurrogate = /[\uD800-\uDFFF]/u;
export function hasInvalidPullRequestWritingCharacters(text: string): boolean {
  return loneSurrogate.test(text) || hasBinaryCharacters(text);
}

const markdownText = (maxBytes: number) => z.string().max(maxBytes).refine(
  value => !hasInvalidPullRequestWritingCharacters(value) && !!value.trim()
    && encoder.encode(value).byteLength <= maxBytes,
  `Use nonempty UTF-8 text up to ${maxBytes} bytes.`,
);

export const PullRequestWritingSchema = z.strictObject({
  version: z.literal(PULL_REQUEST_WRITING_VERSION),
  source: z.enum(["shipped", "personal"]),
  digest: z.hash("sha256"),
  markdown: markdownText(PULL_REQUEST_WRITING_MAX_BYTES),
});
export type PullRequestWriting = z.infer<typeof PullRequestWritingSchema>;

export const PullRequestWritingSettingsSchema = z.strictObject({
  revision: z.string(),
  active: PullRequestWritingSchema,
  override: z.string().nullable(),
});
export type PullRequestWritingSettings = z.infer<typeof PullRequestWritingSettingsSchema>;
export const PullRequestWritingSettingsErrorSchema = z.strictObject({ revision: z.string(), error: z.string() });
export type PullRequestWritingSettingsError = z.infer<typeof PullRequestWritingSettingsErrorSchema>;

export const PullRequestRepoSlotSchema = z.string().max(20).refine(isArchiveRepoSlot, "Use an issued repository slot.");
export const PullRequestReviewBaseSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("branch"), name: z.string().min(1).max(4096) }),
  z.strictObject({ kind: z.literal("default") }),
  z.strictObject({ kind: z.literal("unknown") }),
  z.strictObject({ kind: z.literal("stacked"), parentTaskId: z.string().min(1).max(500) }),
]);
export type PullRequestReviewBase = z.infer<typeof PullRequestReviewBaseSchema>;

export const PullRequestDraftCandidateSchema = z.strictObject({
  title: markdownText(256).refine(value => !/[\r\n]/.test(value) && value === value.trim(), "Use a single trimmed title line."),
  body: markdownText(24 * 1024),
  comment: markdownText(8 * 1024).optional(),
  attachments: z.enum(["body", "comment"]).optional(),
}).refine(candidate => candidate.attachments !== "comment" || !!candidate.comment,
  { path: ["comment"], message: "Include the planned attachment comment text." });
export const PullRequestDraftScopeSchema = z.strictObject({
  repoSlot: PullRequestRepoSlotSchema,
  repoRoot: z.string().min(1).max(4096),
  checkout: z.string().min(1).max(4096),
});
export type PullRequestDraftScope = z.infer<typeof PullRequestDraftScopeSchema>;

export const PullRequestPublicationScopeSchema = PullRequestDraftScopeSchema.extend({
  episode: z.string().min(1),
});
export type PullRequestPublicationScope = z.infer<typeof PullRequestPublicationScopeSchema>;

/** Historical submission data only. */
export const PullRequestDraftSchema = PullRequestDraftScopeSchema.extend({
  writing: PullRequestWritingSchema,
  candidate: PullRequestDraftCandidateSchema,
});
export type PullRequestDraft = z.infer<typeof PullRequestDraftSchema>;

export const PullRequestWritingReadSchema = z.strictObject({
  version: z.literal(PULL_REQUEST_WRITING_VERSION),
  repoSlot: PullRequestRepoSlotSchema,
  operation: z.enum(["draft", "publish"]),
  pullRequestUrl: z.string().max(512).regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/).optional(),
});
export const PullRequestWritingReadResultSchema = z.strictObject({
  repoSlot: PullRequestRepoSlotSchema,
  workflow: z.boolean(),
  writing: PullRequestWritingSchema,
  publicationRequirements: z.array(z.string()).optional(),
  evidence: z.array(z.strictObject({
    kind: z.enum(["image", "text"]), displayName: z.string(), caption: z.string(), sha256: z.string(),
    inheritedFromRound: z.number().nullable(), availability: z.enum(["retained", "pruned"]),
  })).optional(),
});
export const PullRequestDraftContestationSchema = z.strictObject({
  finding: markdownText(500),
  rationale: markdownText(2_000),
  evidenceRefs: z.array(markdownText(200)).max(20).optional(),
});
export type PullRequestDraftContestation = z.infer<typeof PullRequestDraftContestationSchema>;
