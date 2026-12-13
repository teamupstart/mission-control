import { parseDocument } from "yaml";
import { z } from "zod";
import { hasInvalidPullRequestWritingCharacters, PULL_REQUEST_WRITING_MAX_BYTES } from "./pull-request-writing.ts";

const encoder = new TextEncoder();
const frontmatter = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;

export function parsePullRequestWriting(source: string):
  | { markdown: string }
  | { code: "too_large" | "invalid_text" | "empty_body" | "invalid_frontmatter" | "unsupported_frontmatter"; message: string } {
  const bytes = encoder.encode(source).byteLength;
  if (bytes > PULL_REQUEST_WRITING_MAX_BYTES) {
    return { code: "too_large", message: `Skill source is ${bytes} UTF-8 bytes. The limit is ${PULL_REQUEST_WRITING_MAX_BYTES} bytes.` };
  }
  if (hasInvalidPullRequestWritingCharacters(source)) {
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

export const PullRequestWritingSourceSchema = z.string().superRefine((value, ctx) => {
  const result = parsePullRequestWriting(value);
  if ("code" in result) ctx.addIssue({ code: "custom", message: result.message, params: { code: result.code } });
});

export const PullRequestWritingUpdateSchema = z.strictObject({
  expectedRevision: z.string().min(1).max(200),
  markdown: PullRequestWritingSourceSchema.nullable(),
});
export type PullRequestWritingUpdate = z.infer<typeof PullRequestWritingUpdateSchema>;
