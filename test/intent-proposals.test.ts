import { after, afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ReviewItem, Session } from "../src/shared/types.ts";
import type { ResolveReview } from "../src/shared/protocol.ts";
import type { LlmRunOptions } from "../src/shared/llm.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { questionHoldsCompletion } from "../src/shared/async-input.ts";
import { deliversContinuation } from "../src/shared/review-item.ts";
import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import {
  INTENT_KEPT_RATIONALE,
  INTENT_NOTICE_LEAD,
  INTENT_PROPOSAL_ACCEPT,
  INTENT_PROPOSAL_DECISION,
  INTENT_PROPOSAL_KEEP,
  INTENT_UNCHANGED_RATIONALE,
  isIntentProposalReview,
  sameIntentWording,
  type SessionIntentChange,
} from "../src/shared/intent.ts";
import { INTENT_MAX } from "../src/shared/protocol.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";

// Intent cards (docs/plans/editable-intent, phase 2): filing and joining, every answer's writes
// and log row, who may answer, stale and flag-off cards, the edit closing a card, the stop-asking
// grant with either answer, the holds, and a restart that keeps them.

const home = tempDir("mission-intent-proposals-");
process.env.MISSION_HOME = home;
process.env.MISSION_PI_EXTENSION = join(home, "missing-extension.js");

const db = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const proposals = await import("../src/server/intent/proposals.ts");
const { parseIntentSummaryReply, startIntentSummaries, summarizeIntentChange } = await import("../src/server/intent/summary.ts");
const { FOREIGN_BLOCKLIST, PLAIN_LEXICON_WORDS } = await import("../src/server/intent/english-lexicon.ts");
const { allLlmRunners } = await import("../src/server/llm/index.ts");
const { editIntent } = await import("../src/server/intent/edit.ts");
const { readSessionIntent } = await import("../src/server/intent/read.ts");
const { setIntentStopAsking } = await import("../src/server/intent/stop-asking.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { classifyPending } = await import("../src/server/foreman/pending.ts");
const { clampPromptWithin } = await import("../src/server/util/prompt-text.ts");
const { reviewShapeOf } = await import("../src/server/home-dispatch/approval.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

db.openDb();

type RegistryT = InstanceType<typeof Registry>;
type Reviews = InstanceType<typeof ReviewManager>;

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
}

let sent: Array<{ sessionId: string; text: string }> = [];
beforeEach(() => {
  setFlag(true);
  sent = [];
  bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok: true }) });
});
afterEach(() => bindIntentNoticeOutbox(null));

/** A judged session (an SDK session carries Foreman's implicit invite) with an opening intent. */
function opened(registry: RegistryT, name: string, objective = "Ship the parser"): Session {
  const s = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.captureAcceptedPrompt(s.id, objective, `agent:${name}`);
  registry.resolveGoal(s.id, {
    objective, text: objective, source: "model", relationship: "initial", rationale: "opening request",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, objective);
  return s;
}

function withTask(registry: RegistryT, s: Session, id = `task-${s.name}`): string {
  registry.upsertTask(mkTask({ id, sessionId: s.id, status: "running", worktreePath: s.cwd }));
  return id;
}

/** The operator sends a message; the classifier reads it as `relationship` and files a card. */
function classifierCard(registry: RegistryT, reviews: Reviews, s: Session, message: string,
  relationship: "replace" | "unclear" = "replace", proposed = "Write the docs") {
  registry.captureAcceptedPrompt(s.id, message, s.agentSessionId!);
  const goal = registry.getGoal(s.id)!;
  const decision = proposals.refinerIntentHooks(registry, reviews).decide(s, {
    relationship, objective: relationship === "replace" ? proposed : null, rationale: "a new deliverable",
    instruction: message, revision: goal.promptRevision, objectiveVersion: goal.objectiveVersion,
  });
  return decision;
}

const card = (registry: RegistryT, s: Session): ReviewItem => {
  const open = registry.openIntentProposal(noteKeyFor(s));
  assert.ok(open, "an intent card is open");
  return registry.getReview(open.reviewId)!;
};

const history = (s: Session): SessionIntentChange[] => db.loadSessionIntentChanges(noteKeyFor(s));

function answer(choice: "accept" | "keep", extra: Partial<ResolveReview> = {}): ResolveReview {
  return {
    action: "answer", response: null, by: "human",
    selections: [{ decisionId: INTENT_PROPOSAL_DECISION, selected: [choice], other: null }],
    ...extra,
  } as ResolveReview;
}

const OPERATOR = { operator: true, surface: "browser" } as const;

test("a replace in a judged session files one card and moves nothing; it holds completion and the session keeps working", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "files-card");
  assert.deepEqual(classifierCard(registry, reviews, s, "actually just write the docs"), { kind: "filed" });

  const review = card(registry, s);
  assert.equal(isIntentProposalReview(review), true);
  assert.equal(review.intentProposal?.source, "classifier");
  assert.equal(review.intentProposal?.proposed, "Write the docs");
  assert.equal(review.intentProposal?.currentIntent, "Ship the parser");
  assert.equal(review.intentProposal?.instruction, "actually just write the docs");
  assert.equal(review.waitMode, undefined, "a call-mode card");
  // The intent and its revision stay where they were: the instruction still heads the queue.
  const goal = registry.getGoal(s.id)!;
  assert.equal(goal.objective, "Ship the parser");
  assert.equal(goal.objectiveVersion, 1);
  assert.equal(goal.resolvedPromptRevision, 1);
  assert.equal(goal.pendingPrompts[0]?.revision, 2);
  // Holds: like any open question, but no tool call waits on it, and Foreman never answers it.
  assert.equal(questionHoldsCompletion(review), true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true);
  assert.equal(registry.hasPendingReviewCall(s.id), false);
  assert.equal(classifyPending(registry.getSession(s.id)!, [review]).situation === "input-review", false);
  assert.equal(reviewShapeOf(review).type, "dashboard-only");
  // An answer to it is never delivered as an answer message.
  assert.equal(deliversContinuation({ ...review, status: "answered", resolvedBy: "human" }), false);
  // The refiner's skip reads it.
  assert.equal(proposals.refinerIntentHooks(registry, reviews).cardOpen(s), true);
});

test("intent comparison uses the Goal job's default Haiku model, sends both texts intact at INTENT_MAX and skips oversized inputs", async (t) => {
  const { INTENT_MAX } = await import("../src/shared/protocol.ts");
  const { setLlmConfig } = await import("../src/server/llm/config.ts");
  // Only Goal uses Claude. Leave its model unconfigured to exercise the shipped default.
  const previousModel = process.env.MISSION_GOAL_MODEL;
  process.env.MISSION_GOAL_MODEL = "";
  t.after(() => {
    if (previousModel === undefined) delete process.env.MISSION_GOAL_MODEL;
    else process.env.MISSION_GOAL_MODEL = previousModel;
    db.deleteAppConfig(APP_CONFIG_ENTRIES.llm);
  });
  setLlmConfig({ runner: "codex", runners: { goal: "claude" } });
  const calls: Array<{ prompt: string; runner: string; model?: string }> = [];
  for (const runner of allLlmRunners()) {
    t.mock.method(runner, "run", async (prompt: string, options?: LlmRunOptions) => {
      calls.push({ prompt, runner: runner.id, model: options?.model });
      return JSON.stringify({ summary: "Change the final requirement." });
    });
  }
  const current = "Current".padEnd(INTENT_MAX - 1, "x") + "A";
  const proposed = "Proposed".padEnd(INTENT_MAX - 1, "y") + "B";
  const signal = new AbortController().signal;
  assert.equal(await summarizeIntentChange(current, proposed, signal), "Change the final requirement.");
  assert.equal(calls[0]?.runner, "claude");
  assert.equal(calls[0]?.model, "claude-haiku-4-5");
  assert.ok(calls[0]?.prompt.includes(JSON.stringify(current)));
  assert.ok(calls[0]?.prompt.includes(JSON.stringify(proposed)));
  assert.match(calls[0]?.prompt ?? "", /\bin plain English\b/);
  assert.doesNotMatch(calls[0]?.prompt ?? "", /\buser's language\b/i);
  assert.equal(await summarizeIntentChange(current + "!", proposed, signal), null);
  assert.equal(await summarizeIntentChange(current, proposed + "!", signal), null);
  assert.equal(calls.length, 1);
});

test("intent summary parser applies English heuristic checks and literal exemptions across sampled replies", () => {
  assert.deepEqual(parseIntentSummaryReply('{"summary":null}'), { summary: null });
  assert.equal(parseIntentSummaryReply("{}"), null);
  for (const invalid of [false, "  ", "first\nsecond", "x".repeat(281)]) {
    assert.equal(parseIntentSummaryReply(JSON.stringify({ summary: invalid })), null);
  }
  const cases: Array<{ label: string; summary: string; accept: boolean }> = [
    // Non-letter replies pass; any unquoted non-Latin letter in prose is rejected even alongside mostly English text.
    { label: "nonblank reply with no letters", summary: "123 -> 456", accept: true },
    { label: "English sentence with trailing CJK prose", summary: "Keep daily alerts enabled. 停止通知。", accept: false },
    { label: "English sentence with trailing CJK punctuation", summary: "Keep daily alerts enabled。", accept: false },
    { label: "unquoted Cyrillic term in English sentence", summary: "Filter out **Привет** fixtures in backlog search.", accept: false },
    { label: "Russian prose", summary: "Способен уточнён: поиск в бэклоге **должен учитывать спящие задачи**.", accept: false },
    { label: "Russian prose with English filename", summary: "Обновить ReviewModal.tsx: поиск в бэклоге должен учитывать спящие задачи.", accept: false },
    { label: "CJK prose", summary: "将搜索范围扩展到**休眠任务**。", accept: false },
    // Valid technical and everyday English summaries pass directly.
    { label: "valid technical English summary Rotate encryption keys", summary: "Rotate encryption keys.", accept: true },
    { label: "valid English summary with verb Support and compound object client certificates", summary: "Support client certificates.", accept: true },
    { label: "valid software performance English summary Reduce UI jank", summary: "Reduce UI jank.", accept: true },
    { label: "valid English summary with capitalized software tool name Jest", summary: "Run Jest before publishing.", accept: true },
    { label: "valid English summary with possessive software tool name Jest's", summary: "Use Jest's watch mode locally.", accept: true },
    { label: "valid English summary with unlisted technology name Java", summary: "Add Java support.", accept: true },
    { label: "valid English summary with conjunction-joined unlisted names", summary: "Add Java and Kotlin support.", accept: true },
    { label: "valid English summary with comma-listed unlisted names", summary: "Add Java, Kotlin, and Scala support.", accept: true },
    { label: "valid English summary with sentence-initial unlisted name without source", summary: "Java support is now required.", accept: true },
    { label: "valid English summary with unlisted proper names and acronym", summary: "Migrate JVM auth from Okta to Keycloak.", accept: true },
    { label: "TitleCase Danish clause with more unlisted words than English words rejected", summary: "Include Beskeden Straks.", accept: false },
    { label: "valid English summary with ARIA and TODO", summary: "Preserve ARIA roles and resolve TODO comments.", accept: true },
    { label: "lowercase Polish jest stays rejected in prose", summary: "Daily alerts jest active.", accept: false },
    { label: "French cognate phrase Service client rejected", summary: "Service client.", accept: false },
    { label: "French shared-vocabulary 3-word phrase Import direct possible rejected without source", summary: "Import direct possible.", accept: false },
    { label: "French shared-vocabulary 3-word phrase Action collective possible rejected without source", summary: "Action collective possible.", accept: false },
    { label: "French second clause with shared pronoun on isolated after valid English lead-in", summary: "Keep daily alerts active: on vote.", accept: false },
    { label: "French comma-separated clause after English lead-in rejected", summary: "Keep daily alerts active, action collective possible.", accept: false },
    { label: "French no-space comma-separated clause after English lead-in rejected", summary: "Keep daily alerts active,action collective possible.", accept: false },
    { label: "French parenthesized clause after English lead-in rejected", summary: "Keep daily alerts active (action collective possible).", accept: false },
    { label: "French bracketed clause after English lead-in rejected", summary: "Keep daily alerts active [action collective possible].", accept: false },
    { label: "French slash-separated clause after English lead-in rejected", summary: "Keep daily alerts active / action collective possible.", accept: false },
    { label: "French conjunction-joined clause after English lead-in rejected", summary: "Keep daily alerts active and action collective possible.", accept: false },
    { label: "French bold conjunction-joined clause after English lead-in rejected", summary: "Keep daily alerts active and **action collective possible**.", accept: false },
    { label: "French comma-and conjunction-joined clause rejected", summary: "Keep daily alerts active, and action collective possible.", accept: false },
    { label: "French two-word phrase service client after conjunction rejected", summary: "Keep daily alerts active and service client.", accept: false },
    { label: "French two-word clause on vote after conjunction rejected", summary: "Keep daily alerts active and on vote.", accept: false },
    { label: "French two-word phrase service client after determiner rejected", summary: "Keep the daily alerts and service client.", accept: false },
    { label: "French two-word phrase formation continue after determiner rejected", summary: "Keep the daily alerts and formation continue.", accept: false },
    { label: "French two-word clause on vote after determiner rejected", summary: "Keep the daily alerts and on vote.", accept: false },
    { label: "French two-word clause on ignore after conjunction rejected", summary: "Keep daily alerts active and on ignore.", accept: false },
    { label: "French two-word clause on ignore after colon rejected", summary: "Keep daily alerts active: on ignore.", accept: false },
    { label: "ordinary English use of ignore accepted", summary: "Keep daily alerts active and ignore weekends.", accept: true },
    { label: "English conjunction-joined summary with permit verb accepted", summary: "Keep daily alerts active and **permit collective action**.", accept: true },
    { label: "French cognate second clause Message important rejected", summary: "Keep daily alerts active. Message important.", accept: false },
    { label: "HTML attribute carrying French exception rejected", summary: 'Keep daily alerts active <span title="sauf dimanche">.', accept: false },
    { label: "unverified dotted French phrase inside quotes rejected", summary: 'Keep daily alerts active, "sauf.dimanche".', accept: false },
    { label: "valid English words inside quotes accepted", summary: 'Keep "read only" mode enabled.', accept: true },
    { label: "valid short English summary Send daily alerts", summary: "Send daily alerts.", accept: true },
    { label: "valid short English summary Block guest access", summary: "Block guest access.", accept: true },
    { label: "valid short English summary Send invoices quarterly", summary: "Send invoices quarterly.", accept: true },
    { label: "valid English summary with per and met and over", summary: "Enforce one pull request per repository over retries until checks are met.", accept: true },
    { label: "valid short imperative English summary Skip empty lines", summary: "Skip empty lines.", accept: true },
    { label: "valid technical English with identifiers and acronyms", summary: "Throttle webhook retries, enforce mTLS certificates, and validate HMAC-SHA256 signatures.", accept: true },
    { label: "valid English with hyphenated compound and contraction", summary: "Don't allow read-only sessions to skip two-factor authentication.", accept: true },
    { label: "valid English with modern software terms", summary: "Preserve backwards compatibility for legacy plugins and pin lockfiles during offline builds.", accept: true },
    { label: "valid English with calendar terms", summary: "Pause scheduled reminders on weekends and holidays.", accept: true },
    // Sampled foreign and mixed-language Latin-script replies (Danish, French, German, Spanish, Romanian) are rejected.
    { label: "English sentence with trailing Danish clause", summary: "Keep the door closed and lås den.", accept: false },
    { label: "English sentence with trailing French constraint", summary: "Keep daily alerts active, sauf dimanche.", accept: false },
    { label: "English sentence with unverified single backticked French word", summary: "Keep daily alerts active, `dimanche`.", accept: false },
    { label: "all-caps English sentence with French constraint", summary: "KEEP DAILY ALERTS ACTIVE, SAUF DIMANCHE.", accept: false },
    { label: "English sentence with Spanish conjunction y", summary: "Send daily alerts y weekly alerts.", accept: false },
    { label: "missing space before capitalized foreign word", summary: "Keep daily alerts enabled.Dimanche.", accept: false },
    { label: "Danish mixed sentence Daily alerts virker stadig", summary: "Daily alerts virker stadig.", accept: false },
    { label: "Spanish mixed sentence Daily alerts quedan habilitadas", summary: "Daily alerts quedan habilitadas.", accept: false },
    { label: "French sentence with English Daily alerts", summary: "Daily alerts restent actifs.", accept: false },
    { label: "German sentence with English Daily alerts", summary: "Daily alerts bleiben unverändert.", accept: false },
    { label: "French sentence with English read only", summary: "Le read only restera obligatoire.", accept: false },
    { label: "Romanian sentence with shared word Include", summary: "Include doar sarcinile inactive.", accept: false },
    { label: "Danish reply with shared imperative Send", summary: "Send beskeden straks.", accept: false },
    { label: "Danish reply with non-ASCII word", summary: "Hold døren lukket.", accept: false },
    { label: "German reply with English loanword Updates", summary: "Neue Updates erscheinen sofort.", accept: false },
    { label: "French reply with English cognate document", summary: "Importer un document.", accept: false },
    { label: "French reply with one accent", summary: "Notifications désormais actives.", accept: false },
    { label: "French unaccented reply Notifications actives", summary: "Notifications actives.", accept: false },
    { label: "short unaccented French reply", summary: "Activer les notifications.", accept: false },
    { label: "unaccented non-English reply", summary: "Notificaciones activas.", accept: false },
    { label: "single foreign word in English sentence", summary: "Enable the les.", accept: false },
    { label: "French elision rejected", summary: "Enable l’objectif.", accept: false },
    { label: "unquoted accented word in English prose", summary: "Enable the new activé.", accept: false },
    { label: "French guillemets outside code", summary: "Enable the « read only » option.", accept: false },
    { label: "French prose quoting English feature name", summary: "Le mode « read only » est activé.", accept: false },
    { label: "French prose with unquoted English hits", summary: "Le mode read only est activé.", accept: false },
    { label: "fully curly-quoted French sentence with no outside prose", summary: "“La recherche doit inclure les tâches en veille.”", accept: false },
    { label: "fully double-quoted French sentence with no outside prose", summary: '"La recherche doit inclure les tâches en veille."', accept: false },
    // Explicit non-prose exceptions, each isolated so removing its rule flips the verdict.
    { label: "backticked code identifier exclusion", summary: "Keep `la_recherche_taches` literal.", accept: true },
    { label: "backticked CLI flag exclusion", summary: "Pass `--no-verify` during local checks.", accept: true },
    { label: "unverified backticked Cyrillic term rejected without source literal", summary: "Filter out `Привет` fixtures in backlog search.", accept: false },
    { label: "ASCII root-path Markdown link and bare HTML tag exclusion", summary: "Add **diagrams** to [the guide](/guide) with ![overview](/overview.png) and <em>captions</em>.", accept: true },
    { label: "non-URL French Markdown link destination rejected", summary: "Keep the [guide](la-recherche-dans-les-tâches) literal.", accept: false },
    { label: "HTML tag with French attribute rejected", summary: "Keep <input placeholder=la-recherche-dans-les-tâches> literal.", accept: false },
    { label: "ASCII multi-segment slash-path exclusion", summary: "Keep la/recherche/dans/les literal.", accept: true },
    { label: "standalone URL exclusion", summary: "Keep https://la-recherche/dans-les literal.", accept: true },
    { label: "unrecognized dotted non-extension phrase rejected", summary: "Keep la.recherche.dans.les literal.", accept: false },
    { label: "dotted filename exclusion", summary: "Update ReviewModal.tsx to include hibernated tasks.", accept: true },
    { label: "unverified double-quoted foreign phrase rejected without source literal", summary: 'Keep "la recherche dans les tâches" literal.', accept: false },
    { label: "unverified curly-quoted foreign phrase rejected without source literal", summary: "Keep “la recherche dans les tâches” literal.", accept: false },
    // Full multi-word Latin-script non-English sentences.
    { label: "French sentence", summary: "La recherche doit inclure les tâches en veille.", accept: false },
    { label: "Spanish sentence", summary: "La búsqueda en el backlog debe incluir las tareas hibernadas.", accept: false },
    { label: "German sentence", summary: "Die Suche im Backlog muss pausierte Aufgaben einschließen.", accept: false },
  ];
  for (const { label, summary, accept } of cases) {
    assert.deepEqual(
      parseIntentSummaryReply(JSON.stringify({ summary })),
      accept ? { summary } : null,
      label,
    );
  }
  // Delimited single-token source literals (quotes or backticks) are accepted ONLY when verified in sourceTexts;
  // multi-word constraints (even when quoted in sourceTexts) are ALWAYS validated as prose.
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Filter out `Привет` fixtures in backlog search." }),
      ["Filter out `Привет` fixtures in backlog search"],
    ),
    { summary: "Filter out `Привет` fixtures in backlog search." },
  );
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: 'Keep "Привет" out of fixtures.' }),
      ['Keep "Привет" out of fixtures.'],
    ),
    { summary: 'Keep "Привет" out of fixtures.' },
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Keep daily alerts active, “sauf dimanche.”" }),
      ["Keep daily alerts active, “sauf dimanche”."],
    ),
    null,
    "multi-word quoted constraint in source intent is never exempted",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: 'Keep daily alerts active, "sauf dimanche".' }),
      ['Activer les alertes, "sauf dimanche".'],
    ),
    null,
    "multi-word straight-quoted French constraint in source intent is never exempted",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Keep daily alerts active, `sauf dimanche`." }),
      ["Keep daily alerts active, `sauf dimanche`."],
    ),
    null,
    "multi-word backticked constraint is never exempted",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: '"Привет"' }),
      ['Use "Привет" in fixtures'],
    ),
    null,
    "verified single-token literal with no outside English prose is rejected",
  );
  // Cue-bearing fixtures isolating source-language detection and non-English source subsequence rejection:
  // "Include active mode." passes standalone (has strict cue "include"), is rejected ONLY when echoed
  // from a French source (isolating isTokenSubsequence), and is accepted when echoed from an English
  // source containing an unlisted project name "Quxly" (isolating hasNonEnglishSourceText independence).
  assert.deepEqual(
    parseIntentSummaryReply(JSON.stringify({ summary: "Include active mode." })),
    { summary: "Include active mode." },
    "cue-bearing English phrase passes standalone",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Include active mode." }),
      ["Configurer le Quxly dans le mode: include active mode."],
    ),
    null,
    "cue-bearing phrase echoed from a French source is rejected by isTokenSubsequence",
  );
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Include active mode." }),
      ["Configure Quxly: include active mode."],
    ),
    { summary: "Include active mode." },
    "unlisted project name Quxly in English source never misclassifies source as non-English",
  );
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Let the process die." }),
      ["Keep the process alive.", "Let the process die."],
    ),
    { summary: "Let the process die." },
    "English source containing die is not misclassified as foreign and accepts matching English summary",
  );
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Enable active mode." }),
      ["Disable active mode for aux input.", "Enable active mode for aux input."],
    ),
    { summary: "Enable active mode." },
    "single foreign marker word aux in an English source does not trigger foreign-source subsequence rejection",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Option active." }),
    ),
    null,
    "bare shared-vocabulary fragment Option active fails the English cue check",
  );
  // Determiner-scoped two-word coordinated noun phrases pass when grounded in an English source,
  // while ungrounded or French-sourced pairs (such as "formation continue") are rejected.
  assert.deepEqual(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Backlog search must **include hibernated tasks** in the board column and rail panel." }),
      ["Searching in backlog does not filter hibernated tasks", "Searching in backlog must include hibernated tasks in the board column and rail panel."],
    ),
    { summary: "Backlog search must **include hibernated tasks** in the board column and rail panel." },
    "English-source-grounded 2-word coordinated noun phrase and rail panel is accepted",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Keep the daily alerts and formation continue." }),
      ["Keep the daily alerts active.", "Keep the daily alerts and add ongoing training."],
    ),
    null,
    "ungrounded French pair formation continue after determiner is rejected on English sources",
  );
  assert.equal(
    parseIntentSummaryReply(
      JSON.stringify({ summary: "Keep the daily alerts and formation continue." }),
      ["Garder les alertes et la formation continue."],
    ),
    null,
    "French-sourced pair formation continue is never grounded as an English coordinated noun phrase",
  );
  // Plain lexicon invariants checked on raw entries before Set deduplication: strictly sorted,
  // unique, lowercase ASCII alphabetic, and disjoint from FOREIGN_BLOCKLIST.
  for (let i = 0; i < PLAIN_LEXICON_WORDS.length; i++) {
    const word = PLAIN_LEXICON_WORDS[i]!;
    assert.match(word, /^[a-z]+$/);
    assert.equal(FOREIGN_BLOCKLIST.has(word), false, `${word} must not overlap FOREIGN_BLOCKLIST`);
    if (i > 0) assert.ok(PLAIN_LEXICON_WORDS[i - 1]! < word, `lexicon must be strictly sorted and unique at ${word}`);
  }
});

test("summarizeIntentChange retries once for English, uses neutral English fallback, and respects cancellation", async (t) => {
  const NEUTRAL = "Update the session intent with the **proposed wording**.";
  // Verify the fixed fallback constant remains valid under the summary schema and English gate.
  assert.deepEqual(parseIntentSummaryReply(JSON.stringify({ summary: NEUTRAL })), { summary: NEUTRAL });
  // Focused end-to-end orchestration cases (language variants live in the parser test above).
  const cases = [
    {
      label: "rejected initial reply recovers via English retry",
      current: "Filter backlog",
      proposed: "Filter backlog including hibernated tasks",
      first: "Способен уточнён: поиск в бэклоге **должен учитывать спящие задачи**.",
      second: "Backlog search must **include hibernated tasks**.",
      expected: "Backlog search must **include hibernated tasks**.",
    },
    {
      label: "conjunction-joined French clause first reply and slash-separated second reply fall back to neutral English",
      current: "Keep daily alerts active for individual actions.",
      proposed: "Keep daily alerts active and enable collective action.",
      first: "Keep daily alerts active and **action collective possible**.",
      second: "Keep daily alerts active / action collective possible.",
      expected: NEUTRAL,
    },
    {
      label: "explicit null abstention on retry without cancellation falls back to neutral English",
      current: "Filter backlog",
      proposed: "Filter backlog including hibernated tasks",
      first: "Notifications désormais actives.",
      second: null,
      expected: NEUTRAL,
    },
    {
      label: "neutral fallback stays neutral on a permission reversal and never leaks non-English source text",
      current: "Operators may approve changes.",
      proposed: "Operators may not approve changes. Aktifkan notifikasi.",
      first: "Activer les notifications.",
      second: "Activer les notifications.",
      expected: NEUTRAL,
    },
  ];
  for (const { label, current, proposed, first, second, expected } of cases) {
    const prompts: string[] = [];
    const mocks = allLlmRunners().map((runner) =>
      t.mock.method(runner, "run", async (prompt: string) => {
        prompts.push(prompt);
        return JSON.stringify({ summary: prompts.length === 1 ? first : second });
      }));
    try {
      const actual = await summarizeIntentChange(current, proposed, new AbortController().signal);
      assert.equal(actual, expected, label);
      assert.equal(prompts.length, 2, `${label} should make one English retry`);
      assert.match(prompts[1] ?? "", /not in English/i);
    } finally {
      for (const m of mocks) m.mock.restore();
    }
  }

  // Direct attempt-1 success: ordinary English, unlisted proper names, English source matching
  // shared foreign spelling ("die"), and source-verified literals.
  for (const [current, proposed, reply] of [
    ["Keep existing encryption keys.", "Rotate encryption keys monthly.", "Rotate encryption keys."],
    ["Keep existing runtimes.", "Add Java support.", "Add Java support."],
    ["Keep the process alive.", "Let the process die.", "Let the process die."],
    ['Keep "Привет" out of fixtures.', 'Keep "Привет" in test fixtures.', 'Keep "Привет" in test fixtures.'],
  ] as const) {
    const directPrompts: string[] = [];
    const directMocks = allLlmRunners().map((runner) =>
      t.mock.method(runner, "run", async (prompt: string) => {
        directPrompts.push(prompt);
        return JSON.stringify({ summary: reply });
      }));
    try {
      const actual = await summarizeIntentChange(current, proposed, new AbortController().signal);
      assert.equal(actual, reply);
      assert.equal(directPrompts.length, 1);
    } finally {
      for (const m of directMocks) m.mock.restore();
    }
  }

  // First-attempt provider errors or malformed non-JSON preserve the unavailable state (null)
  // rather than showing a generic fallback under "AI summary".
  for (const mode of ["throw", "malformed"] as const) {
    const firstFailPrompts: string[] = [];
    const firstFailMocks = allLlmRunners().map((runner) =>
      t.mock.method(runner, "run", async (prompt: string) => {
        firstFailPrompts.push(prompt);
        if (mode === "throw") throw new Error("provider unavailable");
        return "not json at all";
      }));
    try {
      const actual = await summarizeIntentChange(
        "Filter backlog",
        "Filter backlog including hibernated tasks",
        new AbortController().signal,
      );
      assert.equal(actual, null, mode);
      assert.equal(firstFailPrompts.length, 1);
    } finally {
      for (const m of firstFailMocks) m.mock.restore();
    }
  }

  const abortOnFirstFail = new AbortController();
  const abortFailMocks = allLlmRunners().map((runner) =>
    t.mock.method(runner, "run", async () => {
      abortOnFirstFail.abort();
      throw new Error("aborted");
    }));
  try {
    const actual = await summarizeIntentChange(
      "Filter backlog",
      "Filter backlog including hibernated tasks",
      abortOnFirstFail.signal,
    );
    assert.equal(actual, null);
  } finally {
    for (const m of abortFailMocks) m.mock.restore();
  }

  // Provider error thrown during the rewrite call with signal active falls back to the neutral English summary.
  const errorPrompts: string[] = [];
  const errorMocks = allLlmRunners().map((runner) =>
    t.mock.method(runner, "run", async (prompt: string) => {
      errorPrompts.push(prompt);
      if (errorPrompts.length === 1) return JSON.stringify({ summary: "Neue Updates erscheinen sofort." });
      throw new Error("provider unavailable");
    }));
  try {
    const actual = await summarizeIntentChange(
      "Filter backlog",
      "Filter backlog including hibernated tasks",
      new AbortController().signal,
    );
    assert.equal(actual, NEUTRAL);
    assert.equal(errorPrompts.length, 2);
  } finally {
    for (const m of errorMocks) m.mock.restore();
  }

  // Cancellation after the initial non-English reply skips the rewrite and resolves to null.
  const cancelBeforeRetry = new AbortController();
  const beforeRetryPrompts: string[] = [];
  const beforeRetryMocks = allLlmRunners().map((runner) =>
    t.mock.method(runner, "run", async (prompt: string) => {
      beforeRetryPrompts.push(prompt);
      cancelBeforeRetry.abort();
      return JSON.stringify({ summary: "Activer les notifications." });
    }));
  try {
    const actual = await summarizeIntentChange("Keep notifications off", "Enable notifications", cancelBeforeRetry.signal);
    assert.equal(actual, null);
    assert.equal(beforeRetryPrompts.length, 1);
  } finally {
    for (const m of beforeRetryMocks) m.mock.restore();
  }

  // Cancellation during the English rewrite resolves to null after two calls instead of falling back.
  const cancelDuringRetry = new AbortController();
  const duringRetryPrompts: string[] = [];
  const duringRetryMocks = allLlmRunners().map((runner) =>
    t.mock.method(runner, "run", async (prompt: string) => {
      duringRetryPrompts.push(prompt);
      if (duringRetryPrompts.length === 1) return JSON.stringify({ summary: "Notifications désormais actives." });
      cancelDuringRetry.abort();
      return JSON.stringify({ summary: null });
    }));
  try {
    const actual = await summarizeIntentChange("Keep notifications off", "Enable notifications", cancelDuringRetry.signal);
    assert.equal(actual, null);
    assert.equal(duringRetryPrompts.length, 2);
  } finally {
    for (const m of duringRetryMocks) m.mock.restore();
  }
});

test("intent summary publishes 280 characters and marks 281, internal newlines, blanks and null unavailable", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const limit = "Keep " + "clear ".repeat(45) + "docs.";
  assert.equal(limit.length, 280);
  const replies = [limit, limit + "!", "First\nsecond", "First\rsecond", "  \t ", null];
  let calls = 0;
  for (const runner of allLlmRunners()) {
    t.mock.method(runner, "run", async () => JSON.stringify({ summary: replies[calls++] }));
  }
  t.after(startIntentSummaries(registry));
  const published: Array<string | null> = [];
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.intentProposal?.summary !== undefined) {
      published.push(event.review.intentProposal.summary);
    }
  }));
  for (const [i, reply] of replies.entries()) {
    const s = opened(registry, `summary-output-${i}`);
    classifierCard(registry, reviews, s, "write the docs");
    await new Promise<void>(done => setImmediate(done));
    assert.equal(calls, i + 1);
    assert.equal(card(registry, s).intentProposal?.summary, reply === limit ? limit : null);
  }
  assert.deepEqual(published, [limit, null, null, null, null, null]);
});

test("first session observation summarizes only the applicable restored intent proposal", async (t) => {
  const original = new Registry();
  const reviews = new ReviewManager(original);
  const current = opened(original, "restored-current");
  const stale = opened(original, "restored-stale");
  classifierCard(original, reviews, current, "write the docs");
  classifierCard(original, reviews, stale, "write tests", "replace", "Test the parser");
  const currentId = card(original, current).id;
  const staleId = card(original, stale).id;
  original.applyIntentChange(stale.id, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });

  const restored = new Registry();
  const calls: string[] = [];
  const published: string[] = [];
  t.after(startIntentSummaries(restored, async (_current, proposed) => {
    calls.push(proposed);
    return "Replace parser delivery with documentation.";
  }));
  t.after(restored.subscribe(event => {
    if (event.type === "review_upsert" && event.review.intentProposal?.summary !== undefined) published.push(event.review.id);
  }));
  for (const s of [current, stale]) {
    restored.registerSdkSession({ id: s.id, name: s.name!, cwd: s.cwd!, agent: s.agent, agentSessionId: s.agentSessionId! });
  }
  for (const id of [currentId, staleId]) {
    assert.equal(restored.getReview(id)?.status, "pending");
    assert.ok(restored.getReview(id)?.intentProposal);
  }
  assert.equal(restored.reviewStillApplies(restored.getReview(currentId)!), true);
  assert.equal(restored.reviewStillApplies(restored.getReview(staleId)!), false);
  assert.deepEqual(calls, []);
  restored.applyDiscovery([]);
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(calls, ["Write the docs"]);
  assert.deepEqual(published, [currentId]);
  assert.equal(restored.getReview(currentId)?.intentProposal?.summary, "Replace parser delivery with documentation.");
  assert.equal(restored.getReview(staleId)?.intentProposal?.summary, undefined);
  assert.equal(restored.getReview(staleId)?.intentProposal?.summaryState, "stale");
});

test("registry rejects loading and results for a restored stale proposal before any worker refresh", (t) => {
  const original = new Registry();
  const s = opened(original, "unrefreshed-summary");
  classifierCard(original, new ReviewManager(original), s, "write the docs");
  const { id } = card(original, s);
  original.applyIntentChange(s.id, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });

  // Start each write with the matching pair and no in-memory stale notice.
  for (const state of [{ summaryState: "loading" }, { summary: "Write documentation." }, { summary: null }] as const) {
    const restored = new Registry();
    restored.registerSdkSession({ id: s.id, name: s.name!, cwd: s.cwd!, agent: s.agent, agentSessionId: s.agentSessionId! });
    const review = restored.getReview(id)!;
    assert.equal(review.status, "pending");
    assert.ok(review.intentProposal);
    assert.equal(review.intentProposal.summaryState, undefined);
    assert.equal(restored.reviewStillApplies(review), false);
    const updates: ReviewItem[] = [];
    t.after(restored.subscribe(event => {
      if (event.type === "review_upsert" && event.review.id === id) updates.push(event.review);
    }));
    assert.equal(restored.setIntentSummary(id, review.intentProposal, state), false);
    assert.deepEqual(updates.map(item => item.intentProposal?.summaryState), ["stale"]);
    assert.equal(restored.getReview(id)?.intentProposal?.summary, undefined);
  }
});

test("a later subscriber sees filing before loading and a settled proposal never starts loading", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "summary-order");
  const other = opened(registry, "summary-settled-before-loading");
  const calls: string[] = [];
  const events: string[] = [];
  t.after(startIntentSummaries(registry, async (_current, proposed) => {
    calls.push(proposed);
    return "Write documentation instead.";
  }));
  t.after(registry.subscribe(event => {
    if (event.type !== "review_upsert" || event.review.status !== "pending") return;
    const details = event.review.intentProposal;
    if (details) events.push(details.summaryState ?? details.summary ?? "filed");
  }));
  classifierCard(registry, reviews, s, "write docs");
  assert.deepEqual(events, ["filed"]);
  assert.equal(card(registry, s).intentProposal?.summaryState, undefined);
  classifierCard(registry, reviews, other, "write tests", "replace", "Test the parser");
  proposals.resolveIntentProposal(registry, reviews, card(registry, other).id, answer("keep"), "human", OPERATOR);
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(events, ["filed", "filed", "loading", "Write documentation instead."]);
  assert.deepEqual(calls, ["Write the docs"]);
});

test("one comparison of the original intents updates the pending review and preserves joined wordings", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "summary");
  const calls: string[][] = [];
  const events: string[] = [];
  const summary = "Switch from shipping the parser to **writing the docs**.";
  t.after(startIntentSummaries(registry, async (current, proposed) => {
    calls.push([current, proposed]);
    return summary;
  }));
  t.after(registry.subscribe((event) => {
    if (event.type === "review_upsert" && event.review.intentProposal?.summary) events.push(event.review.id);
  }));
  classifierCard(registry, reviews, s, "actually just write the docs");
  const first = card(registry, s);
  assert.equal(first.intentProposal?.summary, undefined);
  const join = (proposed: string) => proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source: "session", proposed, instruction: "Another option", objectiveVersion: 1,
  });
  join("Document the CLI");
  await Promise.resolve();
  assert.equal(card(registry, s).intentProposal?.summaryState, "loading");
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(events, [first.id]);
  assert.equal(card(registry, s).intentProposal?.summary, summary);
  assert.equal(card(registry, s).intentProposal?.summaryState, undefined);
  join("Document the API");
  assert.equal(card(registry, s).intentProposal?.summary, summary);
  assert.equal(card(registry, s).intentProposal?.alternatives.length, 2);
  assert.deepEqual(calls, [["Ship the parser", "Write the docs"]]);
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  assert.deepEqual(history(s).filter(row => row.clicked), []);
});

test("replacing the proposed wording on the same review aborts the old comparison and publishes only the replacement", async (t) => {
  const registry = new Registry();
  const s = opened(registry, "replace-active-comparison");
  const started = deferred();
  const release = deferred();
  const attempts: Array<{ proposed: string; signal: AbortSignal }> = [];
  const published: Array<string | null> = [];
  const replacement = "Test the parser instead of shipping it.";
  t.after(startIntentSummaries(registry, async (_current, proposed, signal) => {
    attempts.push({ proposed, signal });
    if (attempts.length === 1) {
      started.resolve();
      await release.promise;
      return "Write documentation instead.";
    }
    return replacement;
  }));
  classifierCard(registry, new ReviewManager(registry), s, "write the docs");
  await started.promise;
  const original = card(registry, s);
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.id === original.id && event.review.intentProposal?.summary !== undefined) {
      published.push(event.review.intentProposal.summary);
    }
  }));
  assert.equal(attempts[0]?.signal.aborted, false);
  registry.upsertReview({ ...original, intentProposal: { ...original.intentProposal!, proposed: "Test the parser" } });
  assert.equal(attempts[0]?.signal.aborted, true);
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(attempts.map(a => a.proposed), ["Write the docs", "Test the parser"]);
  assert.equal(registry.getReview(original.id)?.intentProposal?.summary, replacement);

  // The cancelled provider ignores its signal and returns after the new summary is visible.
  release.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(published, [replacement]);
  assert.equal(registry.getReview(original.id)?.intentProposal?.summary, replacement);
});

test("registry preserves and publishes summaries only for matching intent pairs without re-filing updates", (t) => {
  const registry = new Registry();
  const s = opened(registry, "summary-reload");
  classifierCard(registry, new ReviewManager(registry), s, "write the docs");
  const { id, intentProposal: pair } = card(registry, s);
  assert.ok(pair);
  const clearWait = t.mock.method(registry, "clearAwaiting");
  const published: ReviewItem[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.id === id) published.push(event.review);
  }));
  const summary = "Write documentation instead of shipping the parser.";
  registry.setIntentSummary(id, pair, { summaryState: "loading" });
  registry.setIntentSummary(id, pair, { summary });
  assert.equal(clearWait.mock.callCount(), 0);
  assert.equal(published.length, 2);
  registry.upsertReviews([db.loadReview(id)!]);
  assert.equal(published.at(-1)?.intentProposal?.summary, summary);
  assert.equal(registry.getReview(id)?.intentProposal?.summary, summary);

  for (const change of [{ currentIntent: "Ship the lexer" }, { proposed: "Test the parser" }]) {
    registry.upsertReview(db.loadReview(id)!);
    registry.setIntentSummary(id, pair, { summary });
    const original = registry.getReview(id)!;
    registry.upsertReview({ ...original, intentProposal: { ...original.intentProposal!, ...change } });
    assert.equal(published.at(-1)?.intentProposal?.summary, undefined);
    const replacement = registry.getReview(id)!.intentProposal!;
    assert.equal(replacement.summary, undefined);

    // Bypass the worker's cancellation checks and deliver old updates directly.
    assert.equal(registry.setIntentSummary(id, replacement, { summaryState: "loading" }), true);
    registry.cancelIntentSummary(id, pair);
    assert.equal(registry.getReview(id)?.intentProposal?.summaryState, "loading");
    registry.setIntentSummary(id, replacement, { summary: "Replacement summary." });
    published.length = 0;
    registry.setIntentSummary(id, pair, { summaryState: "loading" });
    registry.setIntentSummary(id, pair, { summary });
    registry.cancelIntentSummary(id, replacement);
    assert.deepEqual(published, []);
    assert.equal(registry.getReview(id)?.intentProposal?.summary, "Replacement summary.");
    assert.equal(registry.getReview(id)?.intentProposal?.summaryState, undefined);
  }
});

test("a queued proposal becomes stale immediately while both comparison slots stay occupied", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const first = deferred();
  const second = deferred();
  const calls: string[] = [];
  const published: string[] = [];
  t.after(startIntentSummaries(registry, async (_current, proposed) => {
    calls.push(proposed);
    if (proposed === "Write the docs") await first.promise;
    if (proposed === "Test the parser") await second.promise;
    return `${proposed} instead of shipping the parser.`;
  }));
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.intentProposal?.summary !== undefined) published.push(event.review.id);
  }));
  function file(name: string, proposed: string) {
    const session = opened(registry, `summary-queue-${name}`);
    classifierCard(registry, reviews, session, proposed, "replace", proposed);
    const review = card(registry, session);
    assert.equal(review.status, "pending");
    assert.equal(registry.reviewStillApplies(review), true);
    return review;
  }
  const docs = file("docs", "Write the docs");
  const tests = file("tests", "Test the parser");
  const stale = file("stale", "Profile the parser");
  const next = file("next", "Update the CLI");
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(calls, ["Write the docs", "Test the parser"]);
  assert.deepEqual(published, []);
  assert.equal(registry.getReview(stale.id)?.intentProposal?.summaryState, "loading");

  registry.applyIntentChange(stale.sessionId, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });
  assert.equal(registry.reviewStillApplies(registry.getReview(stale.id)!), false);
  assert.equal(registry.getReview(stale.id)?.intentProposal?.summaryState, "stale");
  assert.equal(registry.getReview(next.id)?.intentProposal?.summaryState, "loading");
  first.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(calls, ["Write the docs", "Test the parser", "Update the CLI"]);
  assert.deepEqual(published, [docs.id, next.id]);

  second.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.equal(calls.length, 3);
  assert.deepEqual(published, [docs.id, next.id, tests.id]);
  assert.equal(registry.getReview(stale.id)?.status, "pending");
  assert.equal(registry.getReview(stale.id)?.intentProposal?.summary, undefined);
  assert.equal(registry.getReview(stale.id)?.intentProposal?.summaryState, "stale");
});

test("a running comparison becomes stale before its provider returns and publishes no summary", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "stale-during-comparison");
  const started = deferred();
  const finish = deferred();
  const signals: AbortSignal[] = [];
  t.after(startIntentSummaries(registry, async (_current, _proposed, signal) => {
    signals.push(signal);
    started.resolve();
    await finish.promise;
    return "Replace parser delivery with documentation.";
  }));
  classifierCard(registry, reviews, s, "write the docs");
  await started.promise;
  assert.equal(signals[0]?.aborted, false);
  const review = card(registry, s);
  assert.equal(registry.reviewStillApplies(review), true);
  assert.equal(review.intentProposal?.summaryState, "loading");
  const states: string[] = [];
  const published: Array<string | null> = [];
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.intentProposal?.summaryState) {
      states.push(event.review.intentProposal.summaryState);
    }
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.intentProposal?.summary !== undefined) {
      published.push(event.review.intentProposal.summary);
    }
  }));

  registry.applyIntentChange(s.id, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });
  const stale = registry.getReview(review.id)!;
  assert.equal(stale.status, "pending");
  assert.equal(registry.reviewStillApplies(stale), false);
  assert.equal(stale.intentProposal?.summaryState, "stale");
  assert.deepEqual(states, ["stale"]);
  assert.equal(signals[0]?.aborted, true);
  // Even a matching pair cannot revive a card whose objective version moved.
  registry.setIntentSummary(review.id, review.intentProposal!, { summary: "Obsolete summary." });
  finish.resolve();
  await new Promise<void>(done => setImmediate(done));

  assert.deepEqual(published, []);
  const latest = registry.getReview(review.id)!;
  assert.equal(latest.status, "pending");
  assert.ok(latest.intentProposal);
  assert.equal(latest.intentProposal.summary, undefined);
  assert.equal(latest.intentProposal.summaryState, "stale");
  assert.deepEqual(states, ["stale"]);
});

test("the registry marks unchanged wording stale immediately and only once without a comparison worker", (t) => {
  const registry = new Registry();
  const s = opened(registry, "unchanged-stale");
  classifierCard(registry, new ReviewManager(registry), s, "hmm, maybe the other thing", "unclear");
  const review = card(registry, s);
  assert.equal(review.intentProposal?.proposed, review.intentProposal?.currentIntent);
  assert.equal(review.intentProposal?.summaryState, undefined);
  const updates: ReviewItem[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.id === review.id) updates.push(event.review);
  }));
  registry.applyIntentChange(s.id, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });
  const stale = registry.getReview(review.id)!;
  assert.equal(stale.status, "pending");
  assert.equal(stale.intentProposal?.summaryState, "stale");
  assert.equal(stale.intentProposal?.summary, undefined);
  assert.deepEqual(updates, [stale]);
  registry.applyIntentChange(s.id, {
    patch: { objective: "Ship the compiler", objectiveVersion: 3 }, origin: "amend_auto", actor: "classifier",
  });
  assert.deepEqual(updates, [stale]);
});

test("an objective change clears a published summary and emits stale only for the affected pending card", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "stale-after-publication");
  const other = opened(registry, "still-current");
  const summary = "Write documentation instead.";
  let calls = 0;
  t.after(startIntentSummaries(registry, async () => { calls++; return summary; }));
  classifierCard(registry, reviews, s, "write docs");
  classifierCard(registry, reviews, other, "write docs");
  await new Promise<void>(done => setImmediate(done));
  const review = card(registry, s);
  assert.equal(review.intentProposal?.summary, summary);
  const updates: ReviewItem[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert") updates.push(event.review);
  }));
  registry.applyIntentChange(s.id, {
    patch: { objective: "Ship the lexer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier",
  });
  const stale = registry.getReview(review.id)!;
  assert.equal(stale.status, "pending");
  assert.equal(registry.reviewStillApplies(stale), false);
  assert.equal(stale.intentProposal?.summary, undefined);
  assert.equal(stale.intentProposal?.summaryState, "stale");
  assert.deepEqual(updates, [stale]);
  assert.equal(card(registry, other).intentProposal?.summary, summary);
  assert.equal(calls, 2);

  // The objective update committed by approval must not flash a stale notice.
  const accepting = card(registry, other);
  proposals.resolveIntentProposal(registry, reviews, accepting.id, answer("accept"), "human", OPERATOR);
  assert.equal(registry.getReview(accepting.id)?.status, "answered");
  assert.ok(!updates.some(item => item.id === accepting.id && item.intentProposal?.summaryState === "stale"));
});

test("Keep aborts the comparison, a late summary cannot reopen the card, and a failed comparison leaves the proposal answerable", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "late-summary");
  const late = deferred();
  const attempts: AbortSignal[] = [];
  t.after(startIntentSummaries(registry, async (_current, _proposed, signal) => {
    attempts.push(signal);
    if (attempts.length === 1) { await late.promise; return "Obsolete summary"; }
    throw new Error("provider unavailable");
  }));
  classifierCard(registry, reviews, s, "actually just write the docs");
  const first = card(registry, s);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(attempts[0]?.aborted, false);
  proposals.resolveIntentProposal(registry, reviews, first.id, answer("keep"), "human", OPERATOR);
  assert.equal(attempts[0]?.aborted, true);
  late.resolve();
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(registry.getReview(first.id)?.status, "answered");
  assert.equal(registry.getReview(first.id)?.intentProposal?.summary, undefined);
  classifierCard(registry, reviews, s, "write tests", "replace", "Test the parser");
  await new Promise<void>((done) => setImmediate(done));
  const second = card(registry, s);
  assert.equal(second.intentProposal?.summary, null);
  proposals.resolveIntentProposal(registry, reviews, second.id, answer("accept"), "human", OPERATOR);
  assert.equal(registry.getGoal(s.id)?.objective, "Test the parser");
});

function heldIntentComparisons(t: TestContext) {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const late = deferred();
  const attempts: Array<{ proposed: string; signal: AbortSignal }> = [];
  const published: string[] = [];
  const stop = startIntentSummaries(registry, async (_current, proposed, signal) => {
    attempts.push({ proposed, signal });
    await late.promise;
    return "Obsolete summary";
  });
  t.after(registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.intentProposal?.summary !== undefined) published.push(event.review.id);
  }));
  function file(name: string, proposed: string) {
    const session = opened(registry, name);
    classifierCard(registry, reviews, session, proposed, "replace", proposed);
    return card(registry, session);
  }
  return { registry, file, attempts, published, late, stop };
}

test("review removal aborts the active comparison and suppresses its late summary", async (t) => {
  const { registry, file, attempts, published, late, stop } = heldIntentComparisons(t);
  t.after(stop);
  const review = file("removed-summary", "Write the docs");
  await new Promise<void>(done => setImmediate(done));
  assert.equal(attempts[0]?.signal.aborted, false);
  // Leave the review actionable so only the removal event can prevent publication.
  registry.emit("event", { type: "review_remove", id: review.id });
  assert.equal(attempts[0]?.signal.aborted, true);
  late.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(published, []);
  assert.equal(registry.getReview(review.id)?.intentProposal?.summary, undefined);
});

test("stopping intent summaries aborts both active comparisons, skips queued work and suppresses late results", async (t) => {
  const { registry, file, attempts, published, late, stop } = heldIntentComparisons(t);
  const docs = file("shutdown-docs", "Write the docs");
  const tests = file("shutdown-tests", "Test the parser");
  const queued = file("shutdown-queued", "Update the CLI");
  await new Promise<void>(done => setImmediate(done));
  assert.equal(queued.status, "pending");
  assert.equal(registry.reviewStillApplies(queued), true);
  assert.deepEqual(attempts.map(a => a.proposed), ["Write the docs", "Test the parser"]);
  assert.deepEqual(attempts.map(a => a.signal.aborted), [false, false]);
  stop();
  assert.deepEqual(attempts.map(a => a.signal.aborted), [true, true]);
  late.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(attempts.map(a => a.proposed), ["Write the docs", "Test the parser"]);
  assert.deepEqual(published, []);
  for (const review of [docs, tests, queued]) {
    assert.equal(registry.getReview(review.id)?.intentProposal?.summary, undefined);
    assert.equal(registry.getReview(review.id)?.intentProposal?.summaryState, undefined);
  }
});

test("disabling editable intent cancels the comparison and re-enabling it resumes the pending card", async (t) => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const session = opened(registry, "summary-flag");
  const late = deferred();
  const attempts: AbortSignal[] = [];
  t.after(flags.onFeatureFlagsChanged(config => registry.emitFeatureFlags(config)));
  t.after(startIntentSummaries(registry, async (_current, _proposed, signal) => {
    attempts.push(signal);
    if (attempts.length === 1) {
      await late.promise;
      return "Cancelled summary";
    }
    return "Write the docs instead of shipping the parser.";
  }));
  classifierCard(registry, reviews, session, "write docs");
  const { id } = card(registry, session);
  await new Promise<void>(done => setImmediate(done));
  setFlag(false);
  assert.equal(attempts[0]?.aborted, true);
  assert.equal(registry.getReview(id)?.intentProposal?.summaryState, undefined);
  setFlag(true);
  late.resolve();
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(attempts.length, 2);
  assert.equal(registry.getReview(id)?.intentProposal?.summary, "Write the docs instead of shipping the parser.");
});

test("an unclear verdict keeps the current wording and skips the model after the worker runs", async (t) => {
  const registry = new Registry();
  let calls = 0;
  t.after(startIntentSummaries(registry, async () => { calls++; return null; }));
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unclear-card");
  classifierCard(registry, reviews, s, "hmm, maybe the other thing", "unclear");
  assert.equal(card(registry, s).intentProposal?.proposed, "Ship the parser");
  await new Promise<void>(done => setImmediate(done));
  assert.equal(calls, 0);
});

test("a later proposal joins the open card as an alternative, at most three; Foreman's never joins", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "joins");
  classifierCard(registry, reviews, s, "write the docs instead");
  const first = card(registry, s);
  const file = (text: string, source: "session" | "foreman" = "session") => proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source, proposed: text, instruction: `because ${text}`, objectiveVersion: 1,
  });
  assert.deepEqual(file("Alt one"), { kind: "joined", reviewId: first.id });
  assert.deepEqual(file("Alt one"), { kind: "joined", reviewId: first.id }, "the same wording joins nothing new");
  file("Alt two");
  file("Alt three");
  assert.equal(file("Alt four").kind, "refused");
  assert.equal(file("Foreman's", "foreman").kind, "refused");
  const joined = card(registry, s);
  assert.equal(joined.id, first.id, "still one card");
  assert.deepEqual(joined.intentProposal?.alternatives.map((a) => a.text), ["Alt one", "Alt two", "Alt three"]);
  assert.match(joined.intentProposal?.instruction ?? "", /write the docs instead[\s\S]*because Alt one/);
  assert.equal(registry.pendingReviews(s.id).filter(isIntentProposalReview).length, 1);
});

test("Accept with edited text applies it as a clicked change, resolves the instruction and tells the session", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "accept");
  classifierCard(registry, reviews, s, "write the docs instead");
  // A later message waits behind the card, unclassified.
  registry.captureAcceptedPrompt(s.id, "and keep them short", s.agentSessionId!);
  const review = card(registry, s);

  const result = proposals.resolveIntentProposal(registry, reviews, review.id,
    answer("accept", { intentText: "Write the user docs" }), "human", { operator: true, surface: "desktop" });
  assert.equal(result?.kind, "committed");
  const goal = registry.getGoal(s.id)!;
  assert.equal(goal.objective, "Write the user docs");
  assert.equal(goal.objectiveVersion, 2);
  assert.equal(goal.relationship, "replace");
  assert.equal(goal.resolvedPromptRevision, 2, "the card's instruction resolves with the answer");
  assert.deepEqual(goal.pendingPrompts.map((p) => p.revision), [3], "later instructions stay queued");
  assert.equal(goal.operatorConfirmedVersion, 2);
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.source, row!.actor, row!.surface, row!.clicked, row!.reviewId],
    ["proposal_accepted", "classifier", "human", "desktop", true, review.id]);
  assert.equal(registry.getReview(review.id)?.status, "answered");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "accepted");
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.startsWith(INTENT_NOTICE_LEAD));
  assert.match(sent[0]!.text, /Write the user docs/);
  // The hold is gone and the refiner may classify again.
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
});

test("Keep records the instruction as steering and confirms the intent; a dismissal and an unchanged Accept act as Keep", () => {
  for (const [name, resolution] of [
    ["keep", answer("keep")],
    ["dismiss", { action: "dismiss", response: null, selections: null, by: "human" } as ResolveReview],
    ["accept-same", answer("accept", { intentText: "  Ship the parser  " })],
  ] as const) {
    const registry = new Registry();
    const reviews = new ReviewManager(registry);
    const s = opened(registry, `kept-${name}`);
    classifierCard(registry, reviews, s, "write the docs instead");
    const review = card(registry, s);
    const before = history(s).length;
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, resolution, "human", OPERATOR);
    assert.equal(result?.kind, "committed", name);
    const goal = registry.getGoal(s.id)!;
    assert.equal(goal.objective, "Ship the parser", name);
    assert.equal(goal.objectiveVersion, 1, name);
    assert.equal(goal.relationship, "steer", name);
    assert.equal(goal.resolvedPromptRevision, 2, name);
    assert.equal(goal.operatorConfirmedVersion, 1, name);
    assert.equal(history(s).length, before, `${name}: a Keep changes no text and logs no row`);
    const steering = registry.getGoalSteering(s.id, goal.resolvedPromptRevision);
    assert.equal(steering.at(-1)?.instruction, "write the docs instead", name);
    assert.ok(steering.at(-1)?.rationale.startsWith(INTENT_KEPT_RATIONALE), name);
    assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept", name);
    assert.equal(sent.length, 0, `${name}: a classifier card's Keep sends nothing`);
  }
});

test("Keep over a session's own wording tells it not to propose that again, and the tool refuses a repeat", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "session-kept");
  const filed = proposals.proposeSessionIntent(registry, reviews, s, "Parse and format", "the formatter is needed");
  assert.equal(filed.kind, "filed");
  const review = card(registry, s);
  assert.equal(review.intentProposal?.source, "session");
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep"), "human", OPERATOR);
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /kept the current intent .*do not propose that change again/);
  const again = proposals.proposeSessionIntent(registry, reviews, s, "Parse and format", "still needed");
  assert.equal(again.kind, "refused");
});

test("only the operator or mctl answers a card; any other actor is refused and nothing moves", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "actors");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  for (const [by, operator] of [["foreman", true], ["session:other", true], ["human", false]] as const) {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), by, { operator, surface: "browser" });
    assert.deepEqual(result && result.kind === "refused" ? result.status : null, 403, by);
  }
  assert.equal(registry.getReview(review.id)?.status, "pending");
  const viaMctl = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "mctl", { operator: false, surface: "browser" });
  assert.equal(viaMctl?.kind, "committed");
  const [row] = history(s);
  assert.deepEqual([row!.actor, row!.surface, row!.clicked], ["mctl", "mctl", true]);
  // A settled card writes nothing again.
  const twice = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { intentText: "Other" }), "mctl", { operator: false, surface: "mctl" });
  assert.equal(twice?.kind, "refused");
  assert.equal(registry.getGoal(s.id)?.objective, "Write the docs");
});

test("the operator's edit closes the open card as superseded, in the same write", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "edit-closes");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const edited = editIntent(registry, s.id, { objective: "Ship the parser and its docs", expectedObjectiveVersion: 1 },
    { actor: "human", surface: "browser" });
  assert.equal(edited.ok, true);
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "superseded");
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
});

test("a stale card holds nothing, is refused, and is closed when answered or read", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "stale");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  // The intent moves under it by another path (a seed from a fixture, standing in for any writer).
  registry.applyIntentChange(s.id, { patch: { objective: "Something else", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier" });
  assert.equal(proposals.isInactiveIntentProposal(registry, review), true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.deepEqual(result?.kind === "refused" ? result.status : null, 409);
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(registry.getGoal(s.id)?.objective, "Something else");

  // Reading the Intent tab closes another stale card too.
  const s2 = opened(registry, "stale-read");
  classifierCard(registry, reviews, s2, "write the docs instead");
  const review2 = card(registry, s2);
  registry.applyIntentChange(s2.id, { patch: { objective: "Moved on", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier" });
  assert.equal(readSessionIntent(registry, s2.id)?.proposal, null);
  assert.equal(registry.getReview(review2.id)?.status, "superseded");
});

test("with the flag off a card holds nothing and cannot be answered; it holds again when the flag returns; a dismissal closes it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "flag-flip");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  setFlag(false);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.equal(proposals.refinerIntentHooks(registry, reviews).cardOpen(s), false, "the refiner classifies as today");
  const refused = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.deepEqual(refused?.kind === "refused" ? refused.status : null, 409);
  assert.equal(registry.getReview(review.id)?.status, "pending", "the card stays for reference");
  setFlag(true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true, "active again");
  setFlag(false);
  const dismissed = proposals.resolveIntentProposal(registry, reviews, review.id,
    { action: "dismiss", response: null, selections: null, by: "human" } as ResolveReview, "human", OPERATOR);
  assert.equal(dismissed?.kind, "committed");
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  assert.equal(registry.getGoal(s.id)?.resolvedPromptRevision, 1, "no Goal write");
});

test("a card filed for a judged session stays answerable after the session stops being judged", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged-later");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  registry.withdrawForemanInvite(s.id);
  assert.equal(proposals.isJudgedSession(registry.getSession(s.id)!), false);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR)?.kind, "committed");
  assert.equal(registry.getGoal(s.id)?.objective, "Write the docs");
});

test("the stop-asking checkbox is granted with either answer, logged once, and ignored without a task", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-keep");
  const taskId = withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  assert.equal(review.intentProposal?.canStopAsking, true);
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(db.loadIntentStopAsking(taskId).enabled, true);
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.objectiveVersion, row!.previousVersion, row!.clicked], ["stop_asking_granted", 1, 1, true]);

  const t = opened(registry, "grant-no-task");
  classifierCard(registry, reviews, t, "write the docs instead");
  const noTask = card(registry, t);
  assert.equal(noTask.intentProposal?.canStopAsking, false);
  proposals.resolveIntentProposal(registry, reviews, noTask.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(history(t).some((c) => c.origin === "stop_asking_granted"), false);
});

test("a grant answered with Accept is logged at the accepted version, never one behind it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-accept");
  const taskId = withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  proposals.resolveIntentProposal(registry, reviews, review.id,
    answer("accept", { intentText: "Write the user docs", stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(db.loadIntentStopAsking(taskId).enabled, true);
  const rows = history(s);
  const accepted = rows.find((c) => c.origin === "proposal_accepted")!;
  const granted = rows.find((c) => c.origin === "stop_asking_granted")!;
  assert.deepEqual([accepted.objectiveVersion, accepted.objective], [2, "Write the user docs"]);
  assert.deepEqual(
    [granted.objectiveVersion, granted.previousVersion, granted.objective, granted.previousObjective],
    [2, 2, "Write the user docs", "Write the user docs"],
  );
  assert.ok(rows.every((c) => c.objectiveVersion <= 2), "History never runs backwards");
});

test("under a grant a replace proceeds, an unclear is kept as steering, and a session's proposal applies unclicked", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "granted");
  const taskId = withTask(registry, s);
  assert.equal(setIntentStopAsking(registry, taskId, s.id, true, { actor: "human", surface: "browser" }).ok, true);
  const hooks = proposals.refinerIntentHooks(registry, reviews);
  const verdict = { objective: "Write the docs", rationale: "why", instruction: "x", revision: 2, objectiveVersion: 1 };
  assert.deepEqual(hooks.decide(s, { ...verdict, relationship: "replace" }), { kind: "proceed" });
  const unclear = hooks.decide(s, { ...verdict, relationship: "unclear" });
  assert.equal(unclear.kind, "steer");
  assert.match(unclear.kind === "steer" ? unclear.rationale : "", /^Kept automatically:/);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null, "no card under a grant");

  const auto = proposals.proposeSessionIntent(registry, reviews, s, "Parse, then format", "formatting is required");
  assert.deepEqual(auto, { kind: "approved", objectiveVersion: 2 });
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.actor, row!.clicked, row!.surface], ["proposal_auto_approved", `session:${s.id}`, false, null]);
  assert.equal(sent.length, 0, "the session made the change itself");

  // Revoking stops it: the next proposal files a card.
  setIntentStopAsking(registry, taskId, s.id, false, { actor: "human", surface: "browser" });
  assert.equal(history(s)[0]!.origin, "stop_asking_revoked");
  assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Only format", "scope cut").kind, "filed");
});

test("a session nothing judges cannot propose, with the flag on or off", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged");
  registry.withdrawForemanInvite(s.id);
  const fresh = registry.getSession(s.id)!;
  assert.equal(proposals.proposeSessionIntent(registry, reviews, fresh, "Other", "why").kind, "refused");
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  setFlag(false);
  assert.equal(proposals.proposeSessionIntent(registry, reviews, fresh, "Other", "why").kind, "refused");
});

test("an unjudged session's verdicts proceed as today, with or without a grant", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged-refiner");
  registry.withdrawForemanInvite(s.id);
  const fresh = registry.getSession(s.id)!;
  const hooks = proposals.refinerIntentHooks(registry, reviews);
  const verdict = { objective: "Write the docs", rationale: "why", instruction: "x", revision: 2, objectiveVersion: 1 };
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "replace" }), { kind: "proceed" });
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "unclear" }), { kind: "proceed" });
  const taskId = withTask(registry, fresh);
  setIntentStopAsking(registry, taskId, fresh.id, true, { actor: "human", surface: "browser" });
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "unclear" }), { kind: "proceed" });
});

test("after upgrade only current proposals hold completion and pause classification, unless explicitly disabled", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "restart");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);

  const stale = opened(registry, "restart-stale");
  classifierCard(registry, reviews, stale, "change the output");
  const staleReview = card(registry, stale);
  registry.applyIntentChange(stale.id, { patch: { objective: "Newer", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier" });

  // Reopen the same saved conversation under two possible sets of preview-era choices.
  function restart(overrides: Record<string, boolean>) {
    db.setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides });
    db.closeDb();
    const restored = new Registry();
    for (const session of [s, stale]) {
      restored.registerSdkSession({ id: session.id, agent: "claude", name: session.name!, cwd: session.cwd!, agentSessionId: session.agentSessionId! });
    }
    return restored;
  }
  const disabled = restart({ "editable-intent": false });
  assert.equal(disabled.getReview(review.id)?.status, "pending");
  assert.equal(disabled.openIntentProposal(noteKeyFor(s)), null);
  assert.equal(disabled.completionHeldByQuestion(disabled.getSession(s.id)!), false);

  const reborn = restart({ "relayed-goal-amendments": false });
  const again = reborn.getSession(s.id)!;
  assert.equal(reborn.getReview(review.id)?.status, "pending");
  assert.equal(reborn.openIntentProposal(noteKeyFor(again))?.reviewId, review.id);
  assert.equal(reborn.completionHeldByQuestion(again), true);
  assert.equal(proposals.refinerIntentHooks(reborn, new ReviewManager(reborn)).cardOpen(again), true);
  assert.equal(reborn.getReview(staleReview.id)?.status, "pending");
  assert.equal(reborn.completionHeldByQuestion(reborn.getSession(stale.id)!), false);
  assert.equal(reborn.openIntentProposal(noteKeyFor(stale)), null);
  // And the daemon never queues a generic answer message for it.
  db.openDb().prepare("UPDATE reviews SET mcp_wait_detached_at = 1 WHERE id = ?").run(review.id);
  proposals.resolveIntentProposal(reborn, new ReviewManager(reborn), review.id, answer("keep"), "human", OPERATOR);
  assert.deepEqual(db.loadReviewContinuationCandidates(review.id), []);
  assert.equal(reborn.completionHeldByQuestion(reborn.getSession(s.id)!), false);
});

// ---- review follow-ups (PR #2138) ---------------------------------------------------------

test("a card for an over-long intent stays within INTENT_MAX, so Accept as is still answers", async () => {
  const { INTENT_MAX } = await import("../src/shared/protocol.ts");
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "long-card");
  const long = `${"x".repeat(INTENT_MAX)}\n\nrestriction`;
  const filed = proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source: "session", proposed: long, instruction: "keep the restriction", objectiveVersion: 1,
  });
  assert.equal(filed.kind, "filed");
  const review = card(registry, s);
  const proposed = review.intentProposal!.proposed;
  assert.ok(proposed.length <= INTENT_MAX, `stored ${proposed.length} characters, over ${INTENT_MAX}`);
  assert.match(proposed, /restriction$/, "the tail is kept");
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { intentText: proposed }), "human", OPERATOR);
  assert.equal(result?.kind, "committed");
  assert.equal(registry.getGoal(s.id)?.objective, proposed);
});

test("an edit whose Goal publication throws still takes the superseded card out of the Registry", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "edit-publish-throws");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "session_upsert" && event.session.id === s.id) throw new Error("subscriber failed");
  });
  try {
    const edited = editIntent(registry, s.id, { objective: "Ship the parser and its docs", expectedObjectiveVersion: 1 },
      { actor: "human", surface: "browser" });
    assert.equal(edited.ok, true);
  } finally {
    unsubscribe();
  }
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "superseded");
  assert.equal(registry.getReview(review.id)?.status, "superseded", "the card was left pending in the Registry");
});

test("a session joining a classifier card with the same wording is still told when the operator keeps", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "same-wording");
  classifierCard(registry, reviews, s, "write the docs instead", "replace", "Write the docs");
  const joined = proposals.proposeSessionIntent(registry, reviews, s, "Write the docs", "the docs matter more");
  assert.equal(joined.kind, "joined");
  const review = card(registry, s);
  assert.deepEqual(review.intentProposal?.alternatives, [], "the repeated wording is not shown twice");
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep"), "human", OPERATOR);
  assert.equal(sent.length, 1, "Keep told the session nothing");
  assert.match(sent[0]!.text, /do not propose that change again/);
  assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Write the docs", "again").kind, "refused");
});

test("a wording kept long ago is still refused after many later ones were kept at the same version", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "kept-many");
  for (let i = 0; i < 22; i++) {
    assert.equal(proposals.proposeSessionIntent(registry, reviews, s, `Wording ${i}`, "why").kind, "filed");
    proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep"), "human", OPERATOR);
  }
  const again = proposals.proposeSessionIntent(registry, reviews, s, "Wording 0", "why");
  assert.equal(again.kind, "refused");
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
});

test("a grant set elsewhere marks the session's task summary, so an open Intent tab rereads", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-summary");
  const taskId = withTask(registry, s);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, undefined);
  assert.equal(setIntentStopAsking(registry, taskId, null, true, { actor: "mctl", surface: "mctl" }).ok, true);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true);
  assert.equal(setIntentStopAsking(registry, taskId, null, false, { actor: "mctl", surface: "mctl" }).ok, true);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, undefined);

  // A card's checkbox marks it too.
  classifierCard(registry, reviews, s, "write the docs instead");
  proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true);
});

test("an ordinary review carrying the card's decision id with no stored proposal resolves the ordinary way", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-a-card");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR), null);
  setFlag(false);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, { action: "dismiss", by: "human" } as ResolveReview, "human", OPERATOR), null);
});

test("an ordinary review with the card's decision id and no stored proposal is not shown as dashboard-only", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-a-card-shape");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(reviewShapeOf(review).type, "question");
  classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(reviewShapeOf(card(registry, s)).type, "dashboard-only");
});

test("under a grant a session's proposal that drops the operator's handoff hold files a card instead", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "handoff-hold", `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
  const taskId = withTask(registry, s);
  assert.equal(setIntentStopAsking(registry, taskId, s.id, true, { actor: "human", surface: "browser" }).ok, true);
  const dropped = proposals.proposeSessionIntent(registry, reviews, s, "Ship the parser and its docs", "docs too");
  assert.equal(dropped.kind, "filed");
  assert.equal(registry.getGoal(s.id)?.objectiveVersion, 1, "nothing applied without the operator");
  proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep"), "human", OPERATOR);
  const kept = proposals.proposeSessionIntent(registry, reviews, s, `Ship the parser and its tests\n${GOAL_OPERATOR_HANDOFF_ONLY}`, "tests too");
  assert.deepEqual(kept, { kind: "approved", objectiveVersion: 2 });
});

test("an answer whose settled publication throws still refreshes the grant and tells the session", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "settled-publish-throws");
  withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  let publications = 0;
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.status !== "pending") {
      publications++;
      throw new Error("subscriber failed");
    }
  });
  try {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
    assert.equal(result?.kind, "committed");
  } finally {
    unsubscribe();
  }
  assert.ok(publications >= 1);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true, "the grant refresh was skipped");
  assert.equal(sent.length, 1, "the session was not told");
});

test("a card committed before its publication threw holds the replacement instead of letting it apply", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "filing-publish-throws");
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert") throw new Error("subscriber failed");
  });
  let decision;
  try {
    decision = classifierCard(registry, reviews, s, "write the docs instead");
  } finally {
    unsubscribe();
  }
  assert.deepEqual(decision, { kind: "filed" });
  assert.ok(registry.openIntentProposal(noteKeyFor(s)), "the committed card stands");
});

test("an open intent card does not read as an agent blocked inside a request_input call", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-blocked");
  classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(questionHoldsCompletion(card(registry, s)), true, "the card still holds completion");
  assert.equal(reviews.blockedInRequestInputCall(s.id), false);
});

test("a card's proposal moves with its review when another runtime adopts the conversation", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "adopted");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const before = db.loadIntentProposal(review.id)!;
  db.inTransaction(() => reviews.persistRuntimeTransfer(s.id, "term:adopted"));
  const after = db.loadIntentProposal(review.id)!;
  assert.equal(after.sessionId, "term:adopted");
  assert.deepEqual([after.noteKey, after.objectiveVersion], [before.noteKey, before.objectiveVersion]);
});

test("a join whose publication throws still hands back its receipt", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "join-publish-throws");
  classifierCard(registry, reviews, s, "write the docs instead");
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert") throw new Error("subscriber failed");
  });
  try {
    assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Write the docs and examples", "examples too").kind, "joined");
  } finally {
    unsubscribe();
  }
  assert.equal(db.loadIntentProposal(card(registry, s).id)?.alternatives.length, 1);
});

test("an identical ordinary question already pending is not reported as a filed card", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "occupied");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  // The same question with no stored proposal: an ordinary review, as one from before schema 131.
  db.openDb().prepare("DELETE FROM intent_proposals WHERE review_id = ?").run(review.id);
  const filing = proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source: "classifier", proposed: "Write the docs", instruction: "write the docs instead",
    objectiveVersion: 1, promptRevision: registry.getGoal(s.id)!.promptRevision, relationship: "replace",
  });
  assert.equal(filing.kind, "refused");
});

test("a grant refresh whose publication throws still tells the session and commits the answer", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-publish-throws");
  withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  let armed = false;
  const unsubscribe = registry.subscribe((event) => {
    if (armed && event.type === "session_upsert") throw new Error("subscriber failed");
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.status !== "pending") armed = true;
  });
  try {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
    assert.equal(result?.kind, "committed");
  } finally {
    unsubscribe();
  }
  assert.equal(sent.length, 1, "the session was not told");
});

test("an ordinary question carrying the card's decision id still reads as a blocked call", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "legacy-blocked");
  reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }, { id: "keep", label: "Keep" }],
  }]);
  assert.equal(reviews.blockedInRequestInputCall(s.id), true);
});

test("an unedited Accept of an over-long intent's shortened copy keeps the intent", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const long = `Ship the parser ${"and keep every requirement ".repeat(400)}`.trim();
  const s = opened(registry, "long-unclear", long);
  classifierCard(registry, reviews, s, "something unclear", "unclear");
  const review = card(registry, s);
  assert.ok(review.intentProposal!.proposed.length < long.length, "precondition: the box holds a shortened copy");
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.equal(result?.kind, "committed", "Accept was refused rather than read as Keep");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept");
  assert.notEqual(registry.getReview(review.id)?.status, "pending", "the card is settled");
  assert.equal(registry.getGoal(s.id)?.objectiveVersion, 1);
  assert.equal(registry.getGoal(s.id)?.objective, long);
});

test("a review with the card's decision id but no stored proposal still holds completion", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "legacy-holds");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(proposals.isInactiveIntentProposal(registry, review), false);
});

test("a judged session whose card cannot be filed keeps its intent instead of replacing it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unfiled");
  classifierCard(registry, reviews, s, "write the docs instead");
  db.openDb().prepare("DELETE FROM intent_proposals WHERE review_id = ?").run(card(registry, s).id);
  const decision = classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(decision.kind, "steer");
  assert.match(decision.kind === "steer" ? decision.rationale : "", /^Kept, as no intent card could be filed:/);
});

test("an intent proposal row cannot be stored without its review id", () => {
  assert.throws(() => db.openDb().prepare(`INSERT INTO intent_proposals
    (review_id, note_key, session_id, source, objective_version, proposed, created_at) VALUES (NULL, 'k', 's', 'session', 1, 'x', 1)`).run());
});

// ---- the no-op rule: a proposal that does not change the intent's wording asks nobody ----

test("wording is compared ignoring spacing and line endings, never the words or the handoff hold line", () => {
  assert.equal(sameIntentWording("Ship the parser", "  Ship   the\tparser \n"), true);
  assert.equal(sameIntentWording("Ship the parser\nand its docs", "Ship the parser\r\n\r\n\r\nand  its docs\r\n"), true);
  assert.equal(sameIntentWording("Ship the parser", "Ship the lexer"), false);
  assert.equal(sameIntentWording(`Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`, "Ship the parser"), false, "dropping the hold is a change");
  assert.equal(sameIntentWording(`Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`, `Ship the parser\n  ${GOAL_OPERATOR_HANDOFF_ONLY}  `), true);
  const code = "Run:\n```py\nif x:\n    go()\n```";
  assert.equal(sameIntentWording(code, "Run:\n```py\nif x:\n  go()\n```"), false, "a code example keeps its indentation");
  assert.equal(sameIntentWording(code, `${code}\n`), true);
});

test("a replace that leaves the intent's wording as it is files no card, with or without a grant, and keeps the version", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "noop-replace");
  const same = classifierCard(registry, reviews, s, "keep going as planned", "replace", "  Ship   the parser\n");
  assert.equal(same.kind, "steer");
  assert.match(same.kind === "steer" ? same.rationale : "", new RegExp(`^${INTENT_UNCHANGED_RATIONALE}`));
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.deepEqual(registry.reviewsFor(s.id), [], "no review of any kind was filed");

  const taskId = withTask(registry, s);
  assert.equal(setIntentStopAsking(registry, taskId, s.id, true, { actor: "human", surface: "browser" }).ok, true);
  const granted = classifierCard(registry, reviews, s, "keep going as planned again", "replace", "Ship the parser");
  assert.equal(granted.kind, "steer", "under a grant the unchanged replace is steering, not a version bump");
  assert.equal(registry.getGoal(s.id)?.objectiveVersion, 1);

  // A replace with no text of its own has nothing to offer either: it is kept as steering.
  const bare = opened(registry, "noop-replace-blank");
  const blank = classifierCard(registry, reviews, bare, "and again", "replace", "   ");
  assert.equal(blank.kind, "steer");
  assert.match(blank.kind === "steer" ? blank.rationale : "", /^Kept, as no intent card could be filed:/);
  assert.deepEqual(registry.reviewsFor(bare.id), []);
});

test("a replace that changes the wording, and an unclear verdict whose box holds the current intent, still ask", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const changed = opened(registry, "noop-contrast-changed");
  assert.deepEqual(classifierCard(registry, reviews, changed, "write the docs instead"), { kind: "filed" });
  assert.equal(card(registry, changed).intentProposal?.proposed, "Write the docs");

  const unclear = opened(registry, "noop-contrast-unclear");
  assert.deepEqual(classifierCard(registry, reviews, unclear, "maybe the docs?", "unclear"), { kind: "filed" });
  const review = card(registry, unclear);
  assert.equal(review.intentProposal?.proposed, "Ship the parser", "the box holds the current intent");
  assert.equal(proposals.isInactiveIntentProposal(registry, review), false);
  assert.equal(proposals.withdrawNoopIntentProposals(registry), 0, "the question is not withdrawn");
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("a replace that drops the handoff hold is a change and still asks", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "noop-hold", `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
  assert.deepEqual(classifierCard(registry, reviews, s, "ship the parser, hold or not", "replace", "Ship the parser"), { kind: "filed" });
  assert.equal(card(registry, s).intentProposal?.proposed, "Ship the parser");
  assert.equal(registry.getGoal(s.id)?.objective, `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
});

test("a session's proposal of the current wording, however spaced, is refused with no card, and never joins an open one", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "noop-session");
  for (const text of ["Ship the parser", "  Ship  the parser\r\n", "Ship\tthe parser"]) {
    assert.deepEqual(proposals.proposeSessionIntent(registry, reviews, s, text, "restating it"),
      { kind: "refused", status: 409, reason: proposals.SESSION_PROPOSAL_REFUSALS.unchanged });
  }
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.deepEqual(registry.reviewsFor(s.id), []);

  // With a card open it is not an alternative either: the card keeps the one wording that differs.
  assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Parse and format", "formatting too").kind, "filed");
  const refused = proposals.proposeSessionIntent(registry, reviews, s, "Ship  the parser", "restating it");
  assert.equal(refused.kind, "refused");
  assert.deepEqual(card(registry, s).intentProposal?.alternatives, []);

  // Lifting the hold is a different wording: it still asks.
  const held = opened(registry, "noop-session-hold", `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
  assert.equal(proposals.proposeSessionIntent(registry, reviews, held, `Ship the parser\r\n${GOAL_OPERATOR_HANDOFF_ONLY}\r\n`, "same").kind, "refused");
  assert.equal(proposals.proposeSessionIntent(registry, reviews, held, "Ship the parser", "no hold needed").kind, "filed");
});

test("Foreman's filing of the current wording is refused, including the shortened copy of an over-long intent", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "noop-foreman");
  const foreman = (proposed: string, over: Partial<Parameters<typeof proposals.fileIntentProposal>[2]> = {}) =>
    proposals.fileIntentProposal(registry, reviews, {
      sessionId: s.id, source: "foreman", proposed, instruction: "the operator asked for the lexer", objectiveVersion: 1,
      episodeKey: "intent:1:1", mismatchTrigger: "stale", gaps: ["src/lexer.ts: missing"], ...over,
    });
  for (const text of ["Ship the parser", " Ship  the   parser "]) {
    assert.deepEqual(foreman(text), { kind: "refused", reason: proposals.INTENT_PROPOSAL_REFUSALS.unchanged });
  }
  assert.equal(db.loadForemanIntentProposal(noteKeyFor(s), "intent:1:1"), null, "the episode still has no Foreman card");
  assert.deepEqual(registry.reviewsFor(s.id), []);
  assert.equal(foreman("Ship the lexer").kind, "filed");

  const long = opened(registry, "noop-foreman-long", `${"x".repeat(INTENT_MAX)}\n\nrestriction`);
  const objective = registry.getGoal(long.id)!.objective!;
  assert.ok(objective.length > INTENT_MAX);
  // Both producers of the fallback: the worker's cut, and the card's stored copy.
  for (const fallback of [objective.slice(0, INTENT_MAX), clampPromptWithin(objective, INTENT_MAX)]) {
    const refusal = proposals.fileIntentProposal(registry, reviews, {
      sessionId: long.id, source: "foreman", proposed: fallback, instruction: "why", objectiveVersion: 1,
      episodeKey: "intent:1:1", mismatchTrigger: "stale", gaps: [],
    });
    assert.equal(refusal.kind, "refused", `a ${fallback.length}-character fallback`);
  }
});

test("a shortened copy of an over-long intent that lost the handoff hold in the cut is a proposal to lift it, so it still asks", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const filing = (sessionId: string, proposed: string) => proposals.fileIntentProposal(registry, reviews, {
    sessionId, source: "foreman", proposed, instruction: "why", objectiveVersion: 1,
    episodeKey: "intent:1:1", mismatchTrigger: "stale", gaps: [],
  });
  const unchangedRefusal = { kind: "refused", reason: proposals.INTENT_PROPOSAL_REFUSALS.unchanged };

  // The hold line is the last line: the worker's cut (the first INTENT_MAX characters) loses it, and
  // the card's stored copy (head and tail) keeps it.
  const atEnd = opened(registry, "noop-long-hold-end", `${"x".repeat(INTENT_MAX)}\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
  const endObjective = registry.getGoal(atEnd.id)!.objective!;
  assert.deepEqual(filing(atEnd.id, clampPromptWithin(endObjective, INTENT_MAX)), unchangedRefusal, "the copy that keeps the hold changes nothing");
  assert.equal(proposals.proposeSessionIntent(registry, reviews, atEnd, endObjective.trim().slice(0, INTENT_MAX), "fits the box").kind,
    "filed", "the cut that lost it asks");
  assert.ok(registry.openIntentProposal(noteKeyFor(atEnd)), "the operator is asked about lifting the hold");
  assert.equal(proposals.withdrawNoopIntentProposals(registry), 0, "that card is not withdrawn as a no-op");

  // The hold line is between the stored copy's head (INTENT_MAX less its last 1,000 characters) and the
  // cut's end: the cut keeps it, and the stored copy's elision loses it.
  const inMiddle = opened(registry, "noop-long-hold-middle",
    `${"x".repeat(INTENT_MAX - 500)}\n${GOAL_OPERATOR_HANDOFF_ONLY}\n${"y".repeat(1500)}`);
  const middleObjective = registry.getGoal(inMiddle.id)!.objective!;
  assert.deepEqual(filing(inMiddle.id, middleObjective.trim().slice(0, INTENT_MAX)), unchangedRefusal, "the cut that keeps the hold changes nothing");
  assert.equal(filing(inMiddle.id, clampPromptWithin(middleObjective, INTENT_MAX)).kind, "filed", "the stored copy that lost it asks");

  // Without a hold, either copy changes nothing.
  const plain = opened(registry, "noop-long-plain", `${"x".repeat(INTENT_MAX)}\n\nrestriction`);
  const plainObjective = registry.getGoal(plain.id)!.objective!;
  assert.deepEqual(proposals.proposeSessionIntent(registry, reviews, plain, plainObjective.trim().slice(0, INTENT_MAX), "fits the box"),
    { kind: "refused", status: 409, reason: proposals.SESSION_PROPOSAL_REFUSALS.unchanged });

  // An unedited Accept of the box still reads as a Keep, as before the no-op rule.
  proposals.resolveIntentProposal(registry, reviews, card(registry, atEnd).id, answer("accept"), "human", OPERATOR);
  assert.equal(registry.getGoal(atEnd.id)!.objectiveVersion, 1, "the intent is kept, hold and all");
  assert.equal(registry.getGoal(atEnd.id)!.objective, endObjective);
});

/** A card the way `fileIntentProposal` stored one before the no-op rule: it refuses one now. */
function legacyCard(registry: RegistryT, reviews: Reviews, s: Session, over: {
  source: "classifier" | "session" | "foreman";
  proposed: string;
  relationship?: string | null;
  promptRevision?: number | null;
  alternatives?: Array<{ source: "classifier" | "session" | "foreman"; text: string; instruction: string | null }>;
}): ReviewItem {
  const goal = registry.getGoal(s.id)!;
  const foreman = over.source === "foreman";
  const review = reviews.create(s.id, "input", "Change this session's intent?", `Current intent\n${goal.objective}\n\nProposed intent\n${over.proposed}`, [{
    id: INTENT_PROPOSAL_DECISION,
    question: "Change the intent to the text in the box?",
    options: [{ id: INTENT_PROPOSAL_ACCEPT, label: "Accept" }, { id: INTENT_PROPOSAL_KEEP, label: "Keep current intent" }],
  }], {
    persistWith(created) {
      db.insertIntentProposal({
        reviewId: created.id, noteKey: noteKeyFor(s), sessionId: s.id, taskId: null, source: over.source,
        objectiveVersion: goal.objectiveVersion, promptRevision: over.promptRevision ?? null, relationship: over.relationship ?? null,
        episodeKey: foreman ? "intent:1:1" : null, mismatchTrigger: foreman ? "stale" : null, gaps: foreman ? ["a gap"] : null,
        instruction: "an instruction", proposed: over.proposed, alternatives: over.alternatives ?? [], createdAt: Date.now(),
      });
    },
  });
  return registry.getReview(review.id)!;
}

test("a card that offers nothing to decide drops out, holds nothing, and is closed when read, written or swept", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const foreman = opened(registry, "legacy-foreman");
  const session = opened(registry, "legacy-session");
  const classifier = opened(registry, "legacy-classifier");
  registry.captureAcceptedPrompt(classifier.id, "keep going", classifier.agentSessionId!);
  const revision = registry.getGoal(classifier.id)!.promptRevision;
  const real = opened(registry, "legacy-real");
  const unclear = opened(registry, "legacy-unclear");
  registry.captureAcceptedPrompt(unclear.id, "maybe", unclear.agentSessionId!);
  const withAlternative = opened(registry, "legacy-alternative");

  const noops = [
    legacyCard(registry, reviews, foreman, { source: "foreman", proposed: "Ship the parser" }),
    legacyCard(registry, reviews, session, { source: "session", proposed: " Ship  the parser\n" }),
    legacyCard(registry, reviews, classifier, { source: "classifier", relationship: "replace", promptRevision: revision, proposed: "Ship the parser" }),
  ];
  const keeps = [
    legacyCard(registry, reviews, real, { source: "session", proposed: "Ship the lexer" }),
    legacyCard(registry, reviews, unclear, { source: "classifier", relationship: "unclear", promptRevision: registry.getGoal(unclear.id)!.promptRevision, proposed: "Ship the parser" }),
    legacyCard(registry, reviews, withAlternative, {
      source: "session", proposed: "Ship the parser", alternatives: [{ source: "session", text: "Ship the lexer", instruction: "lexer" }],
    }),
  ];
  for (const review of noops) {
    assert.equal(proposals.isInactiveIntentProposal(registry, review), true, review.id);
    assert.equal(registry.reviewStillApplies(review), false);
    assert.equal(registry.actionablePendingReviews(review.sessionId).includes(review), false, "it is not in the inbox");
    assert.equal(registry.openIntentProposal(noteKeyFor(registry.getSession(review.sessionId)!)), null);
    assert.equal(registry.completionHeldByQuestion(registry.getSession(review.sessionId)!), false, "it holds no completion");
  }
  for (const review of keeps) {
    assert.equal(proposals.isInactiveIntentProposal(registry, review), false, review.id);
    assert.equal(registry.reviewStillApplies(review), true);
  }
  assert.equal(proposals.refinerIntentHooks(registry, reviews).cardOpen(classifier), false, "the classifier reads on");

  // With the flag off nothing is closed; with it on the sweep closes exactly the no-op cards, once.
  const changesBefore = history(foreman).length;
  setFlag(false);
  assert.equal(proposals.withdrawNoopIntentProposals(registry), 0);
  setFlag(true);
  assert.equal(proposals.withdrawNoopIntentProposals(registry), 3);
  assert.equal(proposals.withdrawNoopIntentProposals(registry), 0);
  for (const review of noops) {
    assert.equal(registry.getReview(review.id)?.status, "superseded");
    assert.equal(db.loadIntentProposal(review.id)?.outcome, "superseded");
  }
  for (const review of keeps) assert.equal(registry.getReview(review.id)?.status, "pending");
  assert.equal(history(foreman).length, changesBefore, "closing a card changes no intent");
  assert.equal(sent.length, 0, "and tells no session anything");
});

test("reading the Intent tab or filing a proposal closes a no-op card instead of joining it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const read = opened(registry, "legacy-read");
  const noopRead = legacyCard(registry, reviews, read, { source: "foreman", proposed: "Ship the parser" });
  assert.equal(readSessionIntent(registry, read.id)?.proposal, null);
  assert.equal(registry.getReview(noopRead.id)?.status, "superseded");

  const write = opened(registry, "legacy-write");
  const noopWrite = legacyCard(registry, reviews, write, { source: "session", proposed: "Ship the parser" });
  assert.equal(proposals.proposeSessionIntent(registry, reviews, write, "Parse and format", "formatting").kind, "filed");
  assert.equal(registry.getReview(noopWrite.id)?.status, "superseded");
  const open = card(registry, write);
  assert.notEqual(open.id, noopWrite.id);
  assert.deepEqual(open.intentProposal?.alternatives, [], "the new card did not take the no-op one's place");
});

test("an operator who answers a no-op card before it is swept keeps the intent, and a re-spaced edit is still an edit", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const unedited = opened(registry, "legacy-answer");
  const review = legacyCard(registry, reviews, unedited, { source: "session", proposed: "Ship  the parser" });
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.equal(result?.kind, "committed");
  assert.equal(registry.getGoal(unedited.id)?.objectiveVersion, 1, "Accept of an unedited no-op box is a Keep");
  assert.equal(registry.getGoal(unedited.id)?.objective, "Ship the parser");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept");

  const edited = opened(registry, "legacy-answer-edited");
  const other = legacyCard(registry, reviews, edited, { source: "session", proposed: "Ship the parser" });
  proposals.resolveIntentProposal(registry, reviews, other.id, answer("accept", { intentText: "Ship  the parser" }), "human", OPERATOR);
  assert.equal(registry.getGoal(edited.id)?.objectiveVersion, 2, "the operator's own text is applied as written");
});

test("after a restart the first observation of sessions closes a no-op card and publishes nothing for it", async (t) => {
  const original = new Registry();
  const reviews = new ReviewManager(original);
  const noop = opened(original, "restored-noop");
  const real = opened(original, "restored-real");
  const noopId = legacyCard(original, reviews, noop, { source: "foreman", proposed: "Ship the parser" }).id;
  const realId = legacyCard(original, reviews, real, { source: "session", proposed: "Ship the lexer" }).id;

  const restored = new Registry();
  const calls: string[] = [];
  t.after(startIntentSummaries(restored, async (_current, proposed) => (calls.push(proposed), "Replace the parser with the lexer.")));
  for (const s of [noop, real]) {
    restored.registerSdkSession({ id: s.id, name: s.name!, cwd: s.cwd!, agent: s.agent, agentSessionId: s.agentSessionId! });
  }
  restored.applyDiscovery([]);
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(restored.getReview(noopId)?.status, "superseded");
  assert.equal(restored.getReview(noopId)?.intentProposal?.summaryState, undefined, "no stale notice for a card that was withdrawn");
  assert.equal(restored.getReview(realId)?.status, "pending");
  assert.deepEqual(calls, ["Ship the lexer"], "only the card with something to decide is summarized");
});
