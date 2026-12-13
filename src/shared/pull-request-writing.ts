import { parseDocument } from "yaml";
import { z } from "zod";
import { isArchiveRepoSlot } from "./archives.ts";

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
const frontmatter = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;

export function parsePullRequestWriting(source: string):
  | { markdown: string }
  | { code: "too_large" | "invalid_text" | "empty_body" | "invalid_frontmatter" | "unsupported_frontmatter"; message: string } {
  const bytes = encoder.encode(source).byteLength;
  if (bytes > PULL_REQUEST_WRITING_MAX_BYTES) {
    return { code: "too_large", message: `Skill source is ${bytes} UTF-8 bytes. The limit is ${PULL_REQUEST_WRITING_MAX_BYTES} bytes.` };
  }
  if (loneSurrogate.test(source) || hasBinaryCharacters(source)) {
    return { code: "invalid_text", message: "Skill source must be UTF-8 Markdown without binary characters." };
  }
  const text = source.replace(/^\uFEFF/, "");
  const header = frontmatter.exec(text);
  if (/^---(?:\r?\n|$)/.test(text)) {
    if (!header) return { code: "invalid_frontmatter", message: "Close the skill frontmatter with a line containing ---." };
    const document = parseDocument(header[1] ?? "", { schema: "failsafe" });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) return { code: "invalid_frontmatter", message: problem.message };
    let metadata: unknown;
    try { metadata = document.toJS({ maxAliasCount: 0 }); }
    catch { return { code: "unsupported_frontmatter", message: "Skill frontmatter cannot use YAML aliases." }; }
    const supported = z.strictObject({
      name: z.string().optional(),
      description: z.string().optional(),
      metadata: z.strictObject({ mission: z.strictObject({
        category: z.string().optional(),
        enforcement: z.string().optional(),
      }).optional() }).optional(),
    });
    if (metadata !== null && !supported.safeParse(metadata).success) {
      return { code: "unsupported_frontmatter", message: "Use only name, description, and Mission catalog metadata. Execution directives and companion imports are unsupported." };
    }
  }
  const markdown = text.slice(header?.[0].length ?? 0).trim();
  return markdown ? { markdown } : { code: "empty_body", message: "Enter a Markdown instruction body." };
}

const markdownText = (maxBytes: number) => z.string().max(maxBytes).refine(
  value => !loneSurrogate.test(value) && !hasBinaryCharacters(value) && !!value.trim()
    && encoder.encode(value).byteLength <= maxBytes,
  `Use nonempty UTF-8 text up to ${maxBytes} bytes.`,
);

export const PullRequestWritingSourceSchema = z.string().superRefine((value, ctx) => {
  const result = parsePullRequestWriting(value);
  if ("code" in result) ctx.addIssue({ code: "custom", message: result.message, params: { code: result.code } });
});

export const PullRequestWritingSchema = z.strictObject({
  version: z.literal(PULL_REQUEST_WRITING_VERSION),
  source: z.enum(["shipped", "personal"]),
  digest: z.hash("sha256"),
  markdown: markdownText(PULL_REQUEST_WRITING_MAX_BYTES),
});
export type PullRequestWriting = z.infer<typeof PullRequestWritingSchema>;

export const PullRequestWritingUpdateSchema = z.strictObject({
  expectedRevision: z.string().min(1).max(200),
  markdown: PullRequestWritingSourceSchema.nullable(),
});
export type PullRequestWritingUpdate = z.infer<typeof PullRequestWritingUpdateSchema>;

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
  candidate: PullRequestDraftCandidateSchema.optional(),
});
export const StagePullRequestDraftSchema = z.strictObject({
  version: z.literal(PULL_REQUEST_WRITING_VERSION),
  repoSlot: PullRequestRepoSlotSchema,
  digest: z.hash("sha256"),
  candidate: PullRequestDraftCandidateSchema,
});
export type StagePullRequestDraft = z.infer<typeof StagePullRequestDraftSchema>;
