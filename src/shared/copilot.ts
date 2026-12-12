import { z } from "zod";

// Copilot's knowledge pack: the shapes the generator (`scripts/copilot-knowledge.ts`), the daemon's
// docs index (`src/server/copilot/docs-index.ts`) and the lookup tools share. Browser-safe: no
// `node:` imports. See `docs/copilot.md#knowledge-pack`.

/** The digest's hard cap, in estimated tokens. The generator fails above it. */
export const COPILOT_DIGEST_TOKEN_CAP = 45_000;
/** The generator warns above this, so growth is noticed before it fails a build. */
export const COPILOT_DIGEST_TOKEN_WARN = 40_000;
/**
 * Bytes per token for the estimate, chosen so the cap holds in real tokens. A docs fixture measured
 * once against Claude's tokenizer (`test/copilot-knowledge.test.ts`) came to 3.02 bytes a token, so
 * three bytes a token reads slightly high on dense Markdown rather than low.
 */
export const COPILOT_BYTES_PER_TOKEN = 3;
/** The most `copilot_read_doc` returns in one page, in estimated tokens. */
export const COPILOT_DOC_PAGE_TOKENS = 6_000;
/** The most matches `copilot_search_docs` returns. */
export const COPILOT_SEARCH_LIMIT = 8;
/** The length of each search match's excerpt, in characters. */
export const COPILOT_EXCERPT_CHARS = 300;

const utf8 = new TextEncoder();

/** The size estimate every budget in the knowledge pack is measured in: `ceil(bytes / 3)`. */
export function estimateCopilotTokens(text: string): number {
  return Math.ceil(utf8.encode(text).length / COPILOT_BYTES_PER_TOKEN);
}

/**
 * The harness built-in tools a system resident keeps: none. Copilot reads Mission Control through
 * its Mission MCP tools alone (`COPILOT_MISSION_MCP_TOOLS`), so shell, file reads and edits, web
 * fetches, subagents and skills are removed from the model at launch and on every resume, not
 * merely denied when called.
 */
export const COPILOT_BUILTIN_TOOLS: readonly string[] = [];

/** The code registries the generator can render as a digest section. */
export const COPILOT_REGISTRIES = ["keyboard", "flags", "settings", "residents", "routes", "docs"] as const;
export type CopilotRegistry = (typeof COPILOT_REGISTRIES)[number];

const ManifestPathSchema = z.string().regex(/^(?:docs|copilot)\/[a-z0-9][a-z0-9-]*\.md$/);
const AnchorSchema = z.string().min(1).max(200).regex(/^[\p{L}\p{N}_-]+$/u);

/**
 * One anchor of a doc source. A bare anchor takes the whole section, subsections included;
 * `intro` takes only the text before its first subsection, for a section whose children are too
 * large for the digest but are still reachable through `copilot_read_doc`.
 */
export const CopilotManifestAnchorSchema = z.union([
  AnchorSchema,
  z.strictObject({ anchor: AnchorSchema, intro: z.literal(true) }),
]);
export type CopilotManifestAnchor = z.infer<typeof CopilotManifestAnchorSchema>;

export const CopilotManifestSourceSchema = z.union([
  /**
   * Sections of one Markdown document, in the order listed. With no anchors, the whole document.
   * With `outline`, each listed section is rendered as the titles and keys of its subsections
   * rather than their text: an index Copilot reads with `copilot_read_doc`.
   */
  z.strictObject({
    doc: ManifestPathSchema,
    anchors: z.array(CopilotManifestAnchorSchema).max(40).optional(),
    outline: z.literal(true).optional(),
  }),
  z.strictObject({ registry: z.enum(COPILOT_REGISTRIES) }),
  z.strictObject({ recipes: z.literal("copilot/recipes") }),
]);
export type CopilotManifestSource = z.infer<typeof CopilotManifestSourceSchema>;

export const CopilotManifestSectionSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/).max(64),
  title: z.string().trim().min(1).max(120),
  budgetTokens: z.number().int().positive().max(COPILOT_DIGEST_TOKEN_CAP),
  source: CopilotManifestSourceSchema,
});
export type CopilotManifestSection = z.infer<typeof CopilotManifestSectionSchema>;

/** `copilot/manifest.json`: the ordered list of digest sections. */
export const CopilotManifestSchema = z.strictObject({
  sections: z.array(CopilotManifestSectionSchema).min(1).max(64)
    .refine((sections) => new Set(sections.map((section) => section.id)).size === sections.length, "section ids must be unique"),
});
export type CopilotManifest = z.infer<typeof CopilotManifestSchema>;

/**
 * One heading of one `docs/*.md` file, keyed `path#anchor` (C7). `text` is the heading's own text,
 * up to the next heading of any level, so the index holds each document once; a reader rebuilds a
 * whole section from the entries after it whose `level` is deeper.
 */
export const CopilotDocSectionSchema = z.strictObject({
  key: z.string(),
  path: z.string(),
  anchor: z.string(),
  title: z.string(),
  level: z.number().int().min(1).max(6),
  text: z.string(),
});
export type CopilotDocSection = z.infer<typeof CopilotDocSectionSchema>;

/** `dist/copilot/docs-index.json` (C7). `version` is the index format, not the app version. */
export const COPILOT_DOCS_INDEX_VERSION = 1;
export const CopilotDocsIndexSchema = z.strictObject({
  version: z.literal(COPILOT_DOCS_INDEX_VERSION),
  sections: z.array(CopilotDocSectionSchema),
});
export type CopilotDocsIndex = z.infer<typeof CopilotDocsIndexSchema>;

/** `POST /mcp/copilot/docs/search`, the body of `copilot_search_docs`. */
export const CopilotSearchDocsInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(COPILOT_SEARCH_LIMIT).optional(),
});

/** `POST /mcp/copilot/docs/read`, the body of `copilot_read_doc`. Pages count from 1. */
export const CopilotReadDocInputSchema = z.strictObject({
  path: z.string().min(1).max(200),
  anchor: z.string().min(1).max(200),
  page: z.number().int().min(1).max(1_000).optional(),
});

export interface CopilotDocMatch {
  key: string;
  title: string;
  excerpt: string;
}

export interface CopilotDocPage {
  key: string;
  title: string;
  page: number;
  pages: number;
  text: string;
}

/**
 * `GET /api/copilot/status`: what the daemon's Copilot supervisor is doing, for the Residents
 * page's Copilot section. See `docs/copilot.md#lifecycle-and-cost`.
 */
export interface CopilotStatus {
  profileId: string;
  enabled: boolean;
  /** The live run, or null while none is. */
  runId: string | null;
  /** Consecutive failed launch attempts. */
  failures: number;
  /** Why relaunching stopped after the third consecutive failure, or null while it continues. */
  stoppedReason: string | null;
  stoppedAt: number | null;
  /** When the next relaunch or retry is due, or null when none is scheduled. */
  nextAttemptAt: number | null;
  /** Set while a flag-off completion or a restart on new settings waits for Copilot to be idle. */
  waitingForIdle: "complete" | "restart" | null;
}
