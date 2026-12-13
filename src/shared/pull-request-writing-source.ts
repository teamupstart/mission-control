import { fromMarkdown } from "mdast-util-from-markdown";
import { isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import { hasInvalidPullRequestWritingCharacters, PULL_REQUEST_WRITING_MAX_BYTES } from "./pull-request-writing.ts";

const encoder = new TextEncoder();
const frontmatter = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;
const frontmatterStart = /^---(?:\r?\n|$)/;
const blankLines = /^(?:[ \t]*\r?\n)+/;
const atxHeading = /^ {0,3}#{1,6}(?:[ \t]|\r?\n|$)/;
const setextHeading = /^((?: {0,3}\S[^\r\n]*\r?\n)+?) {0,3}(?:=+|-+)[ \t]*(?:\r?\n|$)/;
const blankLinesAndComments = /^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*/;
const thematicBreak = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*(?:\r?\n|$)/;
const listMarker = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r?\n|$)/;
const codeFence = /^ {0,3}(?:`{3,}[^`\r\n]*|~{3,}[^\r\n]*)(?:\r?\n|$)/;
const quoteMarker = /^ {0,3}>/;
const foldedScalar = /^ {0,3}>(?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+(?:#[^\r\n]*)?)?(?:\r?\n|$)/;
const missingFrontmatterDelimiter = "Close the skill frontmatter with a line containing ---.";
const unsupportedFrontmatterMessage = "Use only name, description, and Mission catalog metadata. Execution directives and companion imports are unsupported.";
const unsupportedExecutionFields = new Set(["allowed-tools", "context", "disable-model-invocation"]);
const supportedFrontmatter = z.strictObject({
  name: z.string().optional(),
  description: z.string().optional(),
  metadata: z.strictObject({ mission: z.strictObject({
    category: z.string().optional(),
    enforcement: z.string().optional(),
  }).optional() }).optional(),
});
type WritingFormat = "file" | "body" | "legacy";
type FrontmatterProblem = { code: "invalid_frontmatter" | "unsupported_frontmatter"; message: string };

function startsWithMarkdownBlock(text: string, hasDelimitedHeader: boolean): boolean {
  // The blank line before this block distinguishes consecutive rules from an empty header.
  if (thematicBreak.test(text)) return true;
  const block = text.replace(blankLinesAndComments, "");
  // A delimited list can be a YAML sequence, so leave it for native validation.
  if ((!hasDelimitedHeader && listMarker.test(block)) || codeFence.test(block)) return true;
  if (!quoteMarker.test(block)) return false;
  // A bare > can open a YAML folded scalar. A second quote marker identifies
  // a Markdown quote that starts with an empty line.
  const yamlOpening = foldedScalar.exec(block);
  return !yamlOpening || quoteMarker.test(block.slice(yamlOpening[0].length));
}

function isMarkdownScalar(contents: unknown, hasDelimitedHeader: boolean): boolean {
  if (!isScalar(contents) || contents.anchor || contents.tag) return false;
  // Quotes inside delimiters identify a YAML value, even next to a dash underline.
  return contents.type === "PLAIN"
    || (!hasDelimitedHeader && (contents.type === "QUOTE_DOUBLE" || contents.type === "QUOTE_SINGLE"));
}

function isMarkdownAfterLeadingRule(
  text: string,
  blocks: ReturnType<typeof fromMarkdown>["children"],
  closingRuleOffset: number | undefined,
  mappingKeys: readonly (number | undefined)[] | null,
  isDelimitedSequence: boolean,
): boolean {
  // A single-line ATX heading can also be a YAML comment. Check what follows it.
  const block = blocks.find(({ type, position }) => type !== "heading" || position?.start.line !== position?.end.line);
  const inline = block?.type === "paragraph" || block?.type === "heading" ? block.children[0] : undefined;
  const startsWithFormatting = inline !== undefined && inline.type !== "text";
  if (isDelimitedSequence) return false;
  const closingRuleMatches = closingRuleOffset === undefined || blocks.some(({ type, position }) =>
    type === "thematicBreak" && position?.start.offset === closingRuleOffset);
  if (block?.type === "list") {
    const offset = block.position?.start.offset;
    if (closingRuleOffset === undefined || !closingRuleMatches || offset === undefined || text[offset] === "-") return false;
    // A colon in a list item can look like a YAML mapping key. Keep native
    // validation when any key starts outside the CommonMark list markers.
    const itemOffsets = new Set(block.children.map(item => item.position?.start.offset));
    return mappingKeys === null || mappingKeys.every(key => key !== undefined && itemOffsets.has(key));
  }
  if (mappingKeys !== null) return false;
  if (block?.type === "thematicBreak") return closingRuleMatches;
  if (!startsWithFormatting) return false;
  // A Setext node ends immediately after its underline.
  if (closingRuleOffset !== undefined && block?.type === "heading" && block.depth === 2
    && block.position?.end.offset === closingRuleOffset + "---".length) return true;
  return closingRuleMatches;
}

function unclosedMappingProblem(contents: unknown): FrontmatterProblem | undefined {
  if (!isMap(contents)) return undefined;
  let hasSupportedField = false;
  for (const { key } of contents.items) {
    if (!isScalar(key) || typeof key.value !== "string") continue;
    if (unsupportedExecutionFields.has(key.value)) return { code: "unsupported_frontmatter", message: unsupportedFrontmatterMessage };
    if (Object.hasOwn(supportedFrontmatter.shape, key.value)) hasSupportedField = true;
  }
  if (hasSupportedField) return { code: "invalid_frontmatter", message: missingFrontmatterDelimiter };
  return undefined;
}

function frontmatterProblemBeforeFence(text: string, blocks: ReturnType<typeof fromMarkdown>["children"], fenceStart: number): FrontmatterProblem | undefined {
  // Check each candidate independently. A following list can make the whole
  // prefix invalid YAML even when the paragraph contains native metadata.
  for (const block of blocks) {
    if (block.type !== "paragraph") continue;
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const { contents, errors, warnings } = parseDocument(text.slice(start, end), { schema: "failsafe" });
    const problem = errors[0] ?? warnings[0];
    if (problem) {
      const quotedScalar = isScalar(contents) && (contents.type === "QUOTE_SINGLE" || contents.type === "QUOTE_DOUBLE");
      if (isMap(contents) || (block.children[0]?.type === "text" && (quotedScalar || isSeq(contents)))) {
        return { code: "invalid_frontmatter", message: problem.message };
      }
    } else {
      const mappingProblem = unclosedMappingProblem(contents);
      if (mappingProblem) return mappingProblem;
    }
  }
  const { contents, errors, warnings } = parseDocument(text.slice(0, fenceStart), { schema: "failsafe" });
  return errors.length || warnings.length ? undefined : unclosedMappingProblem(contents);
}

export function parsePullRequestWriting(source: string, format: WritingFormat = "file"):
  | { markdown: string }
  | { code: "too_large" | "invalid_text" | "empty_body" | "invalid_frontmatter" | "unsupported_frontmatter"; message: string } {
  const bytes = encoder.encode(source).byteLength;
  if (bytes > PULL_REQUEST_WRITING_MAX_BYTES) {
    return { code: "too_large", message: `Skill source is ${bytes} UTF-8 bytes. The limit is ${PULL_REQUEST_WRITING_MAX_BYTES} bytes.` };
  }
  if (hasInvalidPullRequestWritingCharacters(source)) {
    return { code: "invalid_text", message: "Skill source must be UTF-8 Markdown without binary characters." };
  }
  let text = format === "body" ? source : source.replace(/^\uFEFF/, "");
  const opening = format === "body" ? null : frontmatterStart.exec(text);
  if (opening) {
    const header = frontmatter.exec(text);
    const hasDelimitedHeader = Boolean(header);
    const afterRule = text.slice(opening[0].length);
    const separation = format === "file" ? blankLines.exec(afterRule) : null;
    const markdownCandidate = separation ? afterRule.slice(separation[0].length) : "";
    if (startsWithMarkdownBlock(markdownCandidate, hasDelimitedHeader)) return { markdown: text };
    const title = setextHeading.exec(markdownCandidate)?.[1];
    // A dash underline can be mistaken for a closing delimiter. Inspect only
    // the title so a real YAML mapping still goes through frontmatter validation.
    if (title) {
      const { contents, errors, warnings } = parseDocument(title, { schema: "failsafe" });
      if (isMarkdownScalar(contents, hasDelimitedHeader) && !errors.length && !warnings.length) {
        return { markdown: text };
      }
    }
    const blankLineLength = separation?.[0].length ?? 0;
    const closingRuleOffset = header && separation ? header[0].lastIndexOf("---") - opening[0].length - blankLineLength : undefined;
    const markdownBlocks = separation ? fromMarkdown(markdownCandidate).children : [];
    const fenceIndex = markdownBlocks.findIndex(({ type, position }) => {
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (type !== "code" || start === undefined) return false;
      if (closingRuleOffset === undefined) return codeFence.test(markdownCandidate.slice(start));
      return end !== undefined && start < closingRuleOffset && closingRuleOffset < end;
    });
    const fenceStart = markdownBlocks[fenceIndex]?.position?.start.offset;
    if (fenceStart !== undefined) {
      return frontmatterProblemBeforeFence(markdownCandidate, markdownBlocks.slice(0, fenceIndex), fenceStart) ?? { markdown: text };
    }
    const document = header || separation ? parseDocument(header ? header[1] ?? "" : afterRule, { schema: "failsafe" }) : null;
    const contents = document?.contents;
    const problem = document?.errors[0] ?? document?.warnings[0];
    // A blank line can introduce Markdown prose or indented code, both of
    // which YAML can read as scalar text. A recovered node can still have diagnostics.
    if (separation && !problem && (isMarkdownScalar(contents, hasDelimitedHeader) || (contents === null && atxHeading.test(markdownCandidate)))) {
      return { markdown: text };
    }
    // A Markdown rule or Setext underline can resemble a closing delimiter.
    const isValidDelimitedSequence = hasDelimitedHeader && isSeq(contents) && !problem;
    const hasYamlMapping = isMap(contents);
    if (separation && (!hasYamlMapping || hasDelimitedHeader)) {
      const mappingKeys = hasYamlMapping ? contents.items.map(({ key }) => {
        const offset = isNode(key) ? key.range?.[0] : undefined;
        return offset === undefined ? undefined : offset - blankLineLength;
      }) : null;
      if (isMarkdownAfterLeadingRule(markdownCandidate, markdownBlocks, closingRuleOffset, mappingKeys, isValidDelimitedSequence)) {
        return { markdown: text };
      }
    }
    if (!header || !document) return { code: "invalid_frontmatter", message: missingFrontmatterDelimiter };
    if (problem) return { code: "invalid_frontmatter", message: problem.message };
    let metadata: unknown;
    try { metadata = document.toJS({ maxAliasCount: 0 }); }
    catch { return { code: "unsupported_frontmatter", message: "Skill frontmatter cannot use YAML aliases." }; }
    if (metadata !== null && !supportedFrontmatter.safeParse(metadata).success) {
      return { code: "unsupported_frontmatter", message: unsupportedFrontmatterMessage };
    }
    text = text.slice(header[0].length);
  }
  const trimmed = text.trim();
  return trimmed
    ? { markdown: format === "legacy" ? trimmed : text }
    : { code: "empty_body", message: "Enter a Markdown instruction body." };
}

function validateWritingSource(value: string, format: WritingFormat, ctx: z.RefinementCtx, path?: string[]): void {
  const result = parsePullRequestWriting(value, format);
  if ("code" in result) ctx.addIssue({ code: "custom", message: result.message, path, params: { code: result.code } });
}

// Existing strings are skill sources. New editor saves store a tagged Markdown body.
export const PullRequestWritingOverrideSchema = z.union([
  z.string().superRefine((value, ctx) => validateWritingSource(value, "legacy", ctx)),
  z.strictObject({
    format: z.literal("body"),
    markdown: z.string().superRefine((value, ctx) => validateWritingSource(value, "body", ctx)),
  }),
]);
export type PullRequestWritingOverride = z.infer<typeof PullRequestWritingOverrideSchema>;

export const PullRequestWritingUpdateSchema = z.strictObject({
  expectedRevision: z.string().min(1).max(200),
  markdown: z.string().nullable(),
  format: z.literal("body").optional(),
}).superRefine(({ markdown, format }, ctx) => {
  if (markdown !== null) validateWritingSource(markdown, format ?? "legacy", ctx, ["markdown"]);
});
export type PullRequestWritingUpdate = z.infer<typeof PullRequestWritingUpdateSchema>;
