import { getKeywordScanPlan } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin/recommend";
import { createKeywordScanner } from "@secretlint/core/keyword-scan";
import type {
  SecretLintCoreConfig,
  SecretLintRuleCreator,
  SecretLintRuleLocalizeMessages,
  SecretLintRuleMessageTranslate,
  SecretLintRulePattern,
  SecretLintRulePatternContext,
  SecretLintRulePatternCreator,
  SecretLintSourceCode,
} from "@secretlint/types";

/**
 * Narrow synchronous adapter over `@secretlint/core`'s recommended built-in rules.
 *
 * Why a synchronous pattern adapter rather than calling `lintSource()` directly:
 * - `lintSource()` always returns a `Promise`, whereas every Mission Control redaction
 *   boundary (`scrubSecrets`, `PiSdkError` and `ProviderFailure` constructors,
 *   `FactoryEvidence.project`, and live SSE transcript projections) is synchronous.
 * - `@secretlint/core`'s `getKeywordScanPlan()` and `createKeywordScanner()` are synchronous
 *   and already evaluate `when` conditions, parse keyword guards, and emit resolved
 *   `keywordIndexes` for every active pattern.
 * - Every active rule in `SECRETLINT_CONFIG` is a declarative `patterns` rule whose `report()`
 *   callback is synchronous; `test/shared-credential-redaction.test.ts` pins parity against
 *   `@secretlint/core`'s `lintSource()` for the exact same `SECRETLINT_CONFIG`.
 *
 * Ownership boundary with `src/shared/secret-shapes.ts` (`SECRET_TOKEN_SHAPES`):
 * - `SECRET_TOKEN_SHAPES` is the single owner for browser-safe core token families (GitHub,
 *   Anthropic, OpenAI, AWS IAM IDs, Google `AIza`/`ya29.`, Slack `xox[abposr]-`, GitLab
 *   `glpat-`, npm `npm_`, and JWTs) that must run in `src/shared/` and match synthetic or
 *   truncated tokens without production-only checksum/length/allowlist rejections.
 * - `@secretlint/core` owns all remaining third-party vendor token families (Stripe, Shopify,
 *   SendGrid, Linear, Groq, Grafana, Supabase, Databricks, Amazon Bedrock `ABSK`/
 *   `bedrock-api-key-`, Slack webhooks/`xapp-`/`xoxe-`, secondary GitLab tokens, Docker, Figma,
 *   Tailscale, Doppler, Sentry, Telegram, Vercel, etc.).
 *
 * Rules intentionally excluded from `recommendedRules` (measured on `@secretlint/core@15.5.0`,
 * 2026-12-29; see `docs/security.md#credential-redaction` for spike results and provenance):
 * - `@secretlint/secretlint-rule-filter-comments`: untrusted model/provider output must
 *   never be able to suppress redaction with `secretlint-disable`.
 * - `@secretlint/secretlint-rule-gcp`: inspects `.p12`/`.json` files on disk (`create()`).
 * - `@secretlint/secretlint-rule-basicauth` and `@secretlint/secretlint-rule-database-connection-string`:
 *   mask entire URLs including hostnames and skip `.test`/`.internal`; our shared URL rule
 *   strips `user:pass` while preserving the host across all schemes.
 * - `@secretlint/secretlint-rule-privatekey`: requires >=100 base64 chars with ASN.1/OpenSSH
 *   magic bytes and a closing END header; our shared linear PEM scrubber handles all key
 *   armour blocks and streaming headers.
 * - `@secretlint/secretlint-rule-github`, `@secretlint/secretlint-rule-anthropic`,
 *   `@secretlint/secretlint-rule-openai`, `@secretlint/secretlint-rule-npm`: token families
 *   wholly owned by `SECRET_TOKEN_SHAPES` (excluded here so prefixes are never scanned twice).
 */
const EXCLUDED_RULE_IDS = new Set([
  "@secretlint/secretlint-rule-filter-comments",
  "@secretlint/secretlint-rule-gcp",
  "@secretlint/secretlint-rule-basicauth",
  "@secretlint/secretlint-rule-database-connection-string",
  "@secretlint/secretlint-rule-privatekey",
  "@secretlint/secretlint-rule-github",
  "@secretlint/secretlint-rule-anthropic",
  "@secretlint/secretlint-rule-openai",
  "@secretlint/secretlint-rule-npm",
]);

function isPatternCreator(rule: SecretLintRuleCreator<any>): rule is SecretLintRulePatternCreator<any> {
  return Array.isArray((rule as SecretLintRulePatternCreator<any>).patterns);
}

const ACTIVE_RULES: readonly SecretLintRulePatternCreator<any>[] = recommendedRules
  .filter((rule) => !EXCLUDED_RULE_IDS.has(rule.meta.id))
  .map((rule) => {
    if (!isPatternCreator(rule)) {
      throw new Error(
        `secretlint rule ${rule.meta.id} is not a declarative patterns rule; exclude it or update the adapter`,
      );
    }
    return rule;
  });

/** The built-in secretlint rule IDs active in the shared redactor. */
export const SECRETLINT_RULE_IDS: readonly string[] = ACTIVE_RULES.map((rule) => rule.meta.id);

/** Exact `@secretlint/core` config executed by `findSecretlintRanges` (exported for `lintSource` parity tests). */
export const SECRETLINT_CONFIG: SecretLintCoreConfig = {
  rules: ACTIVE_RULES.map((rule) => ({
    id: rule.meta.id,
    rule: rule as SecretLintRuleCreator<any>,
  })),
};

const KEYWORD_PLAN = getKeywordScanPlan({ config: SECRETLINT_CONFIG });
if (!KEYWORD_PLAN) {
  throw new Error("secretlint getKeywordScanPlan returned undefined for active built-in rules");
}
if (KEYWORD_PLAN.alwaysRunsRules || KEYWORD_PLAN.ruleCheck.contentKeywordIndexes.length > 0) {
  throw new Error("secretlint active built-in rules require non-pattern execution unsupported by the sync adapter");
}
const KEYWORD_SCANNER = createKeywordScanner(KEYWORD_PLAN);

interface CompiledPattern {
  readonly regex: RegExp;
  readonly pattern: SecretLintRulePattern<any>;
  readonly keywordIndexes: readonly number[] | null;
}

const RULE_BY_ID = new Map(ACTIVE_RULES.map((rule) => [rule.meta.id, rule]));

function toGlobalRegex(source: string, flags: string): RegExp {
  return new RegExp(source, flags.includes("g") ? flags : `${flags}g`);
}

// Consume secretlint's own resolved plan entries directly (no manual `when` or guard-string parsing).
const COMPILED_PATTERNS: readonly CompiledPattern[] = [
  ...KEYWORD_PLAN.ruleCheck.linePatterns,
  ...KEYWORD_PLAN.ruleCheck.contentPatterns,
].map((entry): CompiledPattern => {
  const hash = entry.profileId.indexOf("#");
  const ruleId = hash > 0 ? entry.profileId.slice(0, hash) : "";
  const rule = RULE_BY_ID.get(ruleId);
  const matches = rule?.patterns.filter((pat) => pat.pattern.source === entry.source) ?? [];
  if (matches.length !== 1) {
    throw new Error(`secretlint plan pattern ${entry.profileId} matched ${matches.length} rule patterns`);
  }
  return {
    regex: toGlobalRegex(entry.source, entry.flags),
    pattern: matches[0]!,
    keywordIndexes: entry.keywordIndexes ?? null,
  };
});

/** Whether secretlint's pre-filter supports scanning a stream in independent line-split parts. */
export const SECRETLINT_SCANS_IN_PARTS = KEYWORD_SCANNER.scansInParts;

/**
 * Minimal translator stub for secretlint's pattern `report()` callbacks.
 * Redaction only consumes reported `[start, end]` ranges and never renders localized diagnostics.
 */
function noopTranslator<T extends SecretLintRuleLocalizeMessages>(_messages: T): SecretLintRuleMessageTranslate<T> {
  return ((messageId: keyof T, data?: Record<string, unknown>) => ({
    message: String(messageId),
    messageId: String(messageId),
    data,
  })) as SecretLintRuleMessageTranslate<T>;
}

function unsupportedSourceMethod(method: string): never {
  throw new Error(`secretlint pattern rule unexpectedly invoked SecretLintSourceCode.${method}()`);
}

function minimalSource(content: string): SecretLintSourceCode {
  return {
    content,
    contentType: "text",
    filePath: "",
    ext: "",
    hasBOM: false,
    locationToRange: () => unsupportedSourceMethod("locationToRange"),
    rangeToLocation: () => unsupportedSourceMethod("rangeToLocation"),
    positionToIndex: () => unsupportedSourceMethod("positionToIndex"),
    indexToPosition: () => unsupportedSourceMethod("indexToPosition"),
    getSourceFilePath: () => undefined,
  } as unknown as SecretLintSourceCode;
}

const MIN_SECRETLINT_TOKEN_LENGTH = 8;

/**
 * Find all secret ranges reported by `@secretlint/core`'s active built-in rules, sorted and
 * merged so callers can mask or flag them in one pass.
 */
export function findSecretlintRanges(text: string): Array<readonly [number, number]> {
  if (text.length < MIN_SECRETLINT_TOKEN_LENGTH) return [];
  const bytes = Buffer.from(text, "utf8");
  const scan = KEYWORD_SCANNER.scan(bytes, { isWhole: true });
  if (!scan.runsRules) return [];

  const rawRanges: Array<readonly [number, number]> = [];
  const source = minimalSource(text);
  const context: SecretLintRulePatternContext<Record<string, never>> = {
    sharedOptions: {},
    options: {},
    source,
    createTranslator: noopTranslator,
    ignore() {},
    report(descriptor) {
      const [start, end] = descriptor.range;
      if (start >= 0 && end > start && end <= text.length) {
        rawRanges.push([start, end]);
      }
    },
  };

  for (const compiled of COMPILED_PATTERNS) {
    if (
      compiled.keywordIndexes !== null &&
      !compiled.keywordIndexes.some((idx) => scan.found[idx] === 1)
    ) {
      continue;
    }
    for (const match of text.matchAll(compiled.regex)) {
      const matchedText = match[0];
      const startIndex = match.index;
      compiled.pattern.report(
        {
          text: matchedText,
          range: [startIndex, startIndex + matchedText.length],
          captures: match,
          groups: match.groups,
        },
        context,
      );
    }
  }

  if (rawRanges.length <= 1) return rawRanges;
  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<readonly [number, number]> = [];
  for (const [start, end] of rawRanges) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) {
      merged[merged.length - 1] = [prev[0], Math.max(prev[1], end)];
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** Whether any active `@secretlint/core` built-in rule matches `text`. */
export function hasSecretlintMatch(text: string): boolean {
  return findSecretlintRanges(text).length > 0;
}
