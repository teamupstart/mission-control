import { coreModelId, isClaudeModelFamily } from "./model.ts";
import { standardTokenPrice } from "./codex-pricing.ts";
import { geminiTokenPrice } from "./gemini-pricing.ts";
import type { ResidentAgent } from "./residents.ts";

/**
 * Published Claude models whose harness reports dollars, independent of picker membership.
 * Entries predating Opus 5.6 and Sonnet 5.6 were verified on 2026-11-02 against
 * https://platform.claude.com/docs/en/about-claude/pricing.
 * No token-rate estimate: the reported cost remains authoritative, including cache tiers.
 *
 * Note: `CLAUDE_FAMILY_VERSIONED_MODEL` below already admits every versioned
 * `claude-{opus,sonnet,haiku,fable}-<version>` ID automatically, so new releases in those
 * families do not need to be added here to support spend caps. This list still covers
 * non-family/historical IDs that the pattern does not match (such as `claude-3-5-haiku`
 * and `claude-mythos-*`) and serves as the published regression test corpus.
 */
export const CLAUDE_REPORTED_SPEND_MODELS = [
  "claude-opus-5-6", "claude-sonnet-5-6",
  "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
  "claude-mythos-5-1", "claude-fable-5", "claude-mythos-5", "claude-opus-5",
  "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5",
  "claude-opus-4-1", "claude-opus-4", "claude-sonnet-5", "claude-sonnet-4-6",
  "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-4-5", "claude-3-5-haiku",
] as const;

/** Any versioned model in a Claude family (`claude-sonnet-5-7`, `claude-opus-6`, etc.). */
const CLAUDE_FAMILY_VERSIONED_MODEL = /^claude-(?:opus|sonnet|haiku|fable)-\d+(?:-\d+)*$/i;

/** Same availability rule for the editor and daemon; the caller resolves defaults. */
export function residentModelSpendAvailable(agent: ResidentAgent, model: string | null): boolean {
  const measurable = {
    claude: () => {
      if (model === null || isClaudeModelFamily(model)) return true;
      const core = coreModelId(model);
      return CLAUDE_FAMILY_VERSIONED_MODEL.test(core) ||
        CLAUDE_REPORTED_SPEND_MODELS.some((id) => id === core);
    },
    codex: () => standardTokenPrice(model) !== null,
    // agy reports tokens, priced from the versioned Gemini table (api-equivalent). agy's own
    // model ids that the table does not know are unpriced, so they cannot hold a cap.
    gemini: () => geminiTokenPrice(model) !== null,
  };
  return measurable[agent]();
}
