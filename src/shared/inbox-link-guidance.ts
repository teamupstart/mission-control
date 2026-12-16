// Shared external-link instruction for agents and sessions submitting to Mission Control Inbox.
//
// Dependency-free and browser-safe: MCP server instructions, Inbox tool descriptions, and
// harness prompt builders import this rule without pulling in Markdown parsing dependencies.

/**
 * Shared written-link policy reused in Inbox tool field descriptions and composed into
 * `EXTERNAL_LINK_RULE` so the written-link rule has one source of truth.
 */
export const WRITTEN_EXTERNAL_LINK_RULE =
  "Include clickable descriptive Markdown links like `[PR #123](https://...)` when you know " +
  "the URL. Never invent or guess a URL.";

/**
 * Shared guidance read by every harness and Inbox submission surface: MCP server instructions,
 * Inbox tool descriptions, and launch-time operator input guidance.
 */
export const EXTERNAL_LINK_RULE =
  "When you reference an external resource in a Mission Control Inbox submission (such as a " +
  "pull request, issue, documentation page, or other URL), follow this rule: " +
  `${WRITTEN_EXTERNAL_LINK_RULE} ` +
  "Keep spoken-only text (`takeaway` and `spokenAnswer`) natural without links or URLs.";
