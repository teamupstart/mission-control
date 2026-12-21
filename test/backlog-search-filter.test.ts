import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_BACKLOG_FILTER,
  backlogFacetCount,
  backlogFacetCounts,
  backlogFilterActive,
  matchesBacklogFilter,
  matchesBacklogSearch,
  matchesHibernatedBacklogFilter,
  searchHighlights,
  taskTextExcerpt,
  EXCERPT_LEAD_ONE_LINE,
  toggleFacet,
  DEP_FACETS,
  type BacklogFilter,
  type BacklogFilterSubject,
} from "../src/web/lib/backlog-filter.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskTextExcerpt } from "../src/web/components/BacklogFilterControls.tsx";
import { parseSearchTerms } from "../src/web/lib/search-text.ts";
import { mkTask } from "./helpers/session-fixture.ts";

const subject = (title: string, over: Partial<ReturnType<typeof mkTask>> = {}, blocked = false): BacklogFilterSubject => ({
  task: mkTask({ title, intent: `Intent for ${title}`, ...over }),
  blocked,
});

const backlog = [
  subject("Fix GitHub auth refresh", { enabled: true }),
  subject("Rotate Codex auth token", { enabled: false }),
  subject("Build on the auth fix", { enabled: true }, true),
  subject("Tidy changelog", { enabled: false, labels: ["docs"] }, true),
];

const shown = (filter: Partial<BacklogFilter>): string[] =>
  backlog
    .filter((s) => matchesBacklogFilter(s, { ...EMPTY_BACKLOG_FILTER, ...filter }))
    .map((s) => s.task.title);

test("an empty filter keeps every task and is not active", () => {
  assert.equal(backlogFilterActive(EMPTY_BACKLOG_FILTER), false);
  assert.equal(backlogFilterActive({ ...EMPTY_BACKLOG_FILTER, query: "   " }), false);
  assert.equal(shown({}).length, 4);
});

test("search matches every word across title, intent, labels and repository name", () => {
  const task = mkTask({ title: "Rotate token", intent: "Codex needs a fresh one", labels: ["Security"], repoRoot: "/w/mission-control" });
  assert.equal(matchesBacklogSearch(task, "ROTATE codex"), true);
  assert.equal(matchesBacklogSearch(task, "security"), true);
  assert.equal(matchesBacklogSearch(task, "mission-control"), true);
  assert.equal(matchesBacklogSearch(task, "rotate github"), false, "every word must match");
  // The full path the repository tooltip shows is searchable too.
  assert.equal(matchesBacklogSearch(task, "/w/mission"), true);
  assert.equal(matchesBacklogSearch(task, "/x/"), false);
});

test("search also matches the agent, kind, priority, model and every repository on the card", () => {
  const task = mkTask({
    title: "Rotate token",
    agent: "codex",
    kind: "ship",
    priority: "high",
    model: "gpt-5.5",
    effort: "max",
    repoRoot: "/w/mission-control",
    extraRepos: [{ repoRoot: "/w/ghostty" }] as ReturnType<typeof mkTask>["extraRepos"],
  });
  for (const query of ["codex", "ship", "high", "gpt-5.5", "max", "ghostty", "rotate codex ghostty"]) {
    assert.equal(matchesBacklogSearch(task, query), true, query);
  }
  assert.equal(matchesBacklogSearch(task, "claude"), false);
  assert.equal(matchesBacklogSearch({ ...task, createdAt: Date.now() - 3 * 3_600_000 }, "3h ago"), true, "added time");
});

test("search matches the autopilot switch and a parked card's skip line", () => {
  const parked = mkTask({ title: "Parked", enabled: false });
  const live = mkTask({ title: "Live", enabled: true });

  assert.equal(matchesBacklogSearch(parked, "off"), true);
  assert.equal(matchesBacklogSearch(parked, "autopilot-off"), true);
  assert.equal(matchesBacklogSearch(live, "autopilot-on"), true);
  assert.equal(matchesBacklogSearch(live, "autopilot-off"), false);
  assert.equal(matchesBacklogSearch(parked, "autopilot-on"), false, "a parked card is not autopilot-on");
  assert.equal(matchesBacklogSearch(parked, "autopilot will skip"), true);
  assert.equal(matchesBacklogSearch(live, "skip"), false, "only a parked card prints the skip line");
});

test("a parked card whose other fields contain \"on\" does not answer autopilot-on", () => {
  const parked = mkTask({
    title: "Production deploy",
    labels: ["production"],
    repoRoot: "/w/mission-control",
    enabled: false,
  });

  assert.equal(matchesBacklogSearch(parked, "autopilot-on"), false);
  assert.equal(matchesBacklogSearch(parked, "autopilot-off"), true);
});

test("facets OR within a facet and AND across facets", () => {
  assert.deepEqual(shown({ deps: ["ready"] }), ["Fix GitHub auth refresh", "Rotate Codex auth token"]);
  assert.deepEqual(shown({ deps: ["blocked"] }), ["Build on the auth fix", "Tidy changelog"]);
  assert.equal(shown({ deps: ["ready", "blocked"] }).length, 4);
  assert.deepEqual(shown({ autopilot: ["off"] }), ["Rotate Codex auth token", "Tidy changelog"]);
  assert.deepEqual(shown({ deps: ["blocked"], autopilot: ["off"] }), ["Tidy changelog"]);
  assert.deepEqual(shown({ deps: ["ready"], autopilot: ["on"], query: "auth" }), ["Fix GitHub auth refresh"]);
});

test("each facet's counts apply the search and the other facet, never their own", () => {
  const counts = backlogFacetCounts(backlog, { ...EMPTY_BACKLOG_FILTER, deps: ["ready"], query: "auth" });
  // Search "auth" leaves three. Dependency counts ignore their own "ready" selection.
  assert.equal(counts.ready, 2);
  assert.equal(counts.blocked, 1);
  // Autopilot counts honour the "ready" selection.
  assert.equal(counts.on, 1);
  assert.equal(counts.off, 1);
});

test("toggling a facet keeps its declared order, and the badge counts checked values", () => {
  assert.deepEqual(toggleFacet(["blocked"], "ready", DEP_FACETS), ["ready", "blocked"]);
  assert.deepEqual(toggleFacet(["ready", "blocked"], "ready", DEP_FACETS), ["blocked"]);
  assert.equal(backlogFacetCount({ query: "x", deps: ["ready"], autopilot: ["on", "off"] }), 3);
});

test("search highlights mark every occurrence of every word, case-insensitively", () => {
  assert.deepEqual(searchHighlights("Auth then auth", "AUTH"), [
    { text: "Auth", hit: true },
    { text: " then ", hit: false },
    { text: "auth", hit: true },
  ]);
  assert.deepEqual(searchHighlights("Plain", ""), [{ text: "Plain", hit: false }]);
});

// What is at stake: the search reaches a task's text, which a card only shows in a tooltip.
// A search for "content" kept ten cards and marked the word on one title, so the other nine
// looked like matches nobody could explain. The excerpt is how each kept card says why.
const INTENT =
  "Engine 11 has a stated hand-off and waits on the S3-backed content delivery work it is superseded by, " +
  "so do not dispatch it as written until that lands and the bucket layout is final.";

test("a card kept for a word its title lacks shows the task text around that word", () => {
  const task = mkTask({ title: "Publish guidance zips", intent: INTENT });
  const excerpt = taskTextExcerpt(task, "content");
  assert.ok(excerpt, "the title lacks the word, so the card must say where it matched");
  assert.match(excerpt, /S3-backed content delivery/);
  assert.ok(excerpt.startsWith("…") && excerpt.endsWith("…"), `cut on both sides: ${excerpt}`);
  // Cut at word boundaries, never through a word.
  assert.match(excerpt, /^… ?[A-Za-z0-9-]+ /);
  assert.match(excerpt, / [A-Za-z0-9-,]+…$/);
});

test("no excerpt when the title already shows every word or the task text holds none", () => {
  const titled = mkTask({ title: "Seed the first curated content", intent: INTENT });
  assert.equal(taskTextExcerpt(titled, "CONTENT"), null, "the title already marks the match");
  assert.equal(taskTextExcerpt(titled, ""), null, "no search, no excerpt");
  const labelled = mkTask({ title: "Tidy changelog", intent: "Short.", labels: ["content"] });
  assert.equal(taskTextExcerpt(labelled, "content"), null, "matched on a label, not the task text");
});

test("a multi-word search excerpts around the word the title is missing, and short text is whole", () => {
  const task = mkTask({ title: "Seed the content", intent: "Use the   S3\nbucket." });
  assert.equal(taskTextExcerpt(task, "content s3"), "Use the S3 bucket.");
});

test("a one-line excerpt opens close to the match so an ellipsis cannot cut the word", () => {
  const task = mkTask({ title: "Publish guidance zips", intent: INTENT });
  const board = taskTextExcerpt(task, "content")!;
  const line = taskTextExcerpt(task, "content", EXCERPT_LEAD_ONE_LINE)!;
  const before = (excerpt: string): number => excerpt.toLowerCase().indexOf("content");
  assert.ok(before(line) <= EXCERPT_LEAD_ONE_LINE + 1, `the word opens the line: ${line}`);
  assert.ok(before(line) < before(board), "the one-line lead is shorter than the Board's");
  assert.ok(line.startsWith("…"), line);
  // A lead that lands exactly on a word's first letter keeps that word.
  assert.match(line, /^…S3-backed content delivery/);
});

test("the excerpt renders the matched words marked, under a Task text label", () => {
  const task = mkTask({ title: "Publish guidance zips", intent: INTENT });
  const html = renderToStaticMarkup(
    createElement(TaskTextExcerpt, { task, query: "content", className: "bl-excerpt" }),
  );
  assert.match(html, /class="bl-excerpt"/);
  assert.match(html, /Task text/);
  assert.match(html, /<mark class="bl-hit">content<\/mark>/);
  const none = renderToStaticMarkup(
    createElement(TaskTextExcerpt, { task, query: "guidance", className: "bl-excerpt" }),
  );
  assert.equal(none, "");
});

test("hibernated tasks match backlog search fields and are hidden by queued-only facets", () => {
  const hibernated = mkTask({
    title: "Migrate billing webhooks",
    intent: "Move webhook verification to the new signing secret",
    status: "hibernated",
    branch: "billing-v2",
    labels: ["payments"],
    enabled: true,
    hibernation: {
      sessionId: "sdk:h",
      runtime: "sdk",
      agentSessionId: "conv",
      permissionMode: null,
      checkout: null,
      noteKey: "conv",
      hibernatedAt: Date.now() - 3 * 86_400_000,
      blocker: {
        kind: "dependency",
        reason: "Needs the staging Stripe key",
        waitingOn: "Priya",
        startedAt: 1,
      },
      failure: { reason: "checkout missing", at: 2, launch: null },
    },
  });

  for (const query of [
    "billing",
    "signing secret",
    "payments",
    "hibernated",
    "billing-v2",
    "dependency",
    "Stripe",
    "Priya",
    "checkout missing",
    "3d ago",
  ]) {
    assert.equal(matchesBacklogSearch(hibernated, query), true, query);
    assert.equal(
      matchesHibernatedBacklogFilter(hibernated, { ...EMPTY_BACKLOG_FILTER, query }),
      true,
      `filter keeps hibernated task for "${query}"`,
    );
  }

  assert.equal(matchesBacklogSearch(hibernated, "unrelated"), false);
  assert.equal(
    matchesHibernatedBacklogFilter(hibernated, { ...EMPTY_BACKLOG_FILTER, query: "unrelated" }),
    false,
  );
  // Hibernated tasks have no autopilot switch and are never scheduled by autopilot.
  assert.equal(matchesBacklogSearch(hibernated, "autopilot-on"), false);
  assert.equal(matchesBacklogSearch(hibernated, "autopilot-off"), false);
  // Queued-only facets hide hibernated tasks so the visible list matches the menu counts.
  assert.equal(
    matchesHibernatedBacklogFilter(hibernated, { ...EMPTY_BACKLOG_FILTER, deps: ["ready"] }),
    false,
  );
  assert.equal(
    matchesHibernatedBacklogFilter(hibernated, { ...EMPTY_BACKLOG_FILTER, autopilot: ["on"] }),
    false,
  );
});

test("hibernated search falls back to updatedAt age rather than createdAt when hibernation record is absent", () => {
  const withoutRecord = mkTask({
    title: "Migrate billing webhooks",
    status: "hibernated",
    hibernation: null,
    createdAt: Date.now() - 5 * 86_400_000,
    updatedAt: Date.now() - 2 * 3_600_000,
  });

  assert.equal(matchesBacklogSearch(withoutRecord, "2h ago"), true, "falls back to updatedAt age");
  assert.equal(matchesBacklogSearch(withoutRecord, "5d ago"), false, "does not use queued createdAt age");
});

test("queued backlog search matches a term unique to the task's branch", () => {
  const queued = subject("Refresh session cache", {
    status: "backlog",
    branch: "feat/queued-branch-only",
  });

  assert.equal(matchesBacklogSearch(queued.task, "queued-branch-only"), true);
  assert.equal(
    matchesBacklogFilter(queued, { ...EMPTY_BACKLOG_FILTER, query: "queued-branch-only" }),
    true,
  );
  assert.equal(
    matchesBacklogFilter(queued, { ...EMPTY_BACKLOG_FILTER, query: "other-branch" }),
    false,
  );
});

test("parseSearchTerms splits unquoted words and preserves double-quoted phrases", () => {
  assert.deepEqual(parseSearchTerms(""), []);
  assert.deepEqual(parseSearchTerms("   "), []);
  assert.deepEqual(parseSearchTerms("ROTATE codex"), ["rotate", "codex"]);
  assert.deepEqual(parseSearchTerms('"Multiple words"'), ["multiple words"]);
  assert.deepEqual(parseSearchTerms('codex "Multiple words" security'), ["codex", "multiple words", "security"]);
  assert.deepEqual(parseSearchTerms('"first phrase" "second phrase"'), ["first phrase", "second phrase"]);
  // Unclosed quotes yield what has been typed so far so live filtering never drops everything on `"`.
  assert.deepEqual(parseSearchTerms('"'), []);
  assert.deepEqual(parseSearchTerms('"   '), []);
  assert.deepEqual(parseSearchTerms('"Multiple'), ["multiple"]);
  assert.deepEqual(parseSearchTerms('"Multiple words'), ["multiple words"]);
  assert.deepEqual(parseSearchTerms('codex "auth token'), ["codex", "auth token"]);
  // Empty and whitespace-only quotes are ignored.
  assert.deepEqual(parseSearchTerms('""'), []);
  assert.deepEqual(parseSearchTerms('"   "'), []);
  assert.deepEqual(parseSearchTerms('"" auth'), ["auth"]);
  // Quotes without surrounding spaces flush cleanly on boundaries.
  assert.deepEqual(parseSearchTerms('auth"Multiple words"codex'), ["auth", "multiple words", "codex"]);
  // Whitespace inside quotes collapses to single spaces and trims outer spaces.
  assert.deepEqual(parseSearchTerms('"  Multiple   words  "'), ["multiple words"]);
  assert.deepEqual(parseSearchTerms('"auth\nrefresh"'), ["auth refresh"]);
  // Curly double quotes work the same as straight double quotes.
  assert.deepEqual(parseSearchTerms("\u201cMultiple words\u201d"), ["multiple words"]);
  // Single quotes stay ordinary characters so apostrophes keep working.
  assert.deepEqual(parseSearchTerms("don't break user's flow"), ["don't", "break", "user's", "flow"]);
});

test("quoted phrases in backlog search require exact contiguous matches within one field", () => {
  const exactTitle = mkTask({ title: "Fix Multiple words handling", intent: "Routine work.", enabled: true });
  const splitWords = mkTask({ title: "Multiple changes to words parser", intent: "Routine work.", enabled: true });
  const reversed = mkTask({ title: "Words in multiple places", intent: "Routine work.", enabled: true });
  const acrossFields = mkTask({ title: "Multiple", intent: "Handle words separately.", enabled: true });
  const wrappedIntent = mkTask({ title: "Search tweak", intent: "Keep exact\nMultiple   words\nmatching.", enabled: true });

  // Unquoted keywords still match per word across any field.
  for (const task of [exactTitle, splitWords, reversed, acrossFields, wrappedIntent]) {
    assert.equal(matchesBacklogSearch(task, "Multiple words"), true, `unquoted matches ${task.title}`);
  }

  // Quoted phrase matches only contiguous occurrences within a single field (case-insensitively).
  assert.equal(matchesBacklogSearch(exactTitle, '"Multiple words"'), true);
  assert.equal(matchesBacklogSearch(exactTitle, '"multiple WORDS"'), true);
  assert.equal(matchesBacklogSearch(wrappedIntent, '"Multiple words"'), true, "matches line-wrapped intent");
  assert.equal(matchesBacklogSearch(splitWords, '"Multiple words"'), false, "words separated in title");
  assert.equal(matchesBacklogSearch(reversed, '"Multiple words"'), false, "words reversed");
  assert.equal(matchesBacklogSearch(acrossFields, '"Multiple words"'), false, "words split across fields");

  // Quoted phrases combine with unquoted keywords and other quoted phrases.
  const codexExact = mkTask({ title: "Fix Multiple words handling", agent: "codex", labels: ["search"] });
  assert.equal(matchesBacklogSearch(codexExact, '"Multiple words" codex'), true);
  assert.equal(matchesBacklogSearch(codexExact, '"Multiple words" claude'), false);
  assert.equal(matchesBacklogSearch(codexExact, '"Fix Multiple" "words handling"'), true);
  assert.equal(matchesBacklogSearch(codexExact, '"Fix Multiple" "missing phrase"'), false);

  // Synthetic autopilot tokens stay separate fields and cannot form a quoted phrase across them.
  assert.equal(matchesBacklogSearch(exactTitle, '"on autopilot-on"'), false);

  // Empty quotes do not activate filtering or hide tasks.
  for (const empty of ['"', '""', '"   "']) {
    assert.equal(backlogFilterActive({ ...EMPTY_BACKLOG_FILTER, query: empty }), false, empty);
    assert.equal(matchesBacklogSearch(exactTitle, empty), true, empty);
  }
});

test("searchHighlights and taskTextExcerpt treat quoted phrases as single terms", () => {
  // Only the exact quoted phrase is highlighted, not an earlier standalone occurrence of one word.
  assert.deepEqual(searchHighlights("Multiple changes for Multiple words", '"Multiple words"'), [
    { text: "Multiple changes for ", hit: false },
    { text: "Multiple words", hit: true },
  ]);
  // Extra whitespace between words in text still highlights as the phrase.
  assert.deepEqual(searchHighlights("Fix Multiple  words", '"Multiple words"'), [
    { text: "Fix ", hit: false },
    { text: "Multiple  words", hit: true },
  ]);
  // Mixed quoted phrase and unquoted keyword highlight both.
  assert.deepEqual(searchHighlights("Fix auth refresh for codex", '"auth refresh" codex'), [
    { text: "Fix ", hit: false },
    { text: "auth refresh", hit: true },
    { text: " for ", hit: false },
    { text: "codex", hit: true },
  ]);
  // Regex metacharacters inside quoted phrases are escaped safely.
  assert.deepEqual(searchHighlights("Fix (a+b) [c]?", '"(a+b) [c]?"'), [
    { text: "Fix ", hit: false },
    { text: "(a+b) [c]?", hit: true },
  ]);
  // Overlapping occurrences of a quoted phrase are both highlighted instead of skipping the second match.
  assert.deepEqual(searchHighlights("a a a", '"a a"'), [{ text: "a a a", hit: true }]);
  // Empty quotes produce no highlight spans.
  assert.deepEqual(searchHighlights("Plain", '""'), [{ text: "Plain", hit: false }]);

  // Title has both words separately, but only intent has the quoted phrase -> excerpt explains why.
  const intentOnlyPhrase = mkTask({
    title: "Multiple changes to words",
    intent: "Ensure the exact Multiple words match is shown in the excerpt.",
  });
  const excerpt = taskTextExcerpt(intentOnlyPhrase, '"Multiple words"');
  assert.ok(excerpt, "title lacks the exact phrase, so intent excerpt is shown");
  assert.match(excerpt, /Multiple words/);
  const html = renderToStaticMarkup(
    createElement(TaskTextExcerpt, { task: intentOnlyPhrase, query: '"Multiple words"', className: "bl-excerpt" }),
  );
  assert.match(html, /<mark class="bl-hit">Multiple words<\/mark>/);

  // Title already contains the exact phrase -> no redundant excerpt.
  const titledPhrase = mkTask({
    title: "Fix Multiple words handling",
    intent: "Ensure the exact Multiple words match is shown.",
  });
  assert.equal(taskTextExcerpt(titledPhrase, '"Multiple words"'), null);
});

test("excerpt truncation preserves a long matched quoted phrase", () => {
  const longPhrase =
    "exact multi word quoted phrase spanning well beyond the ordinary excerpt window";
  const task = mkTask({
    title: "Investigate search truncation",
    intent:
      "Before matching anything here we include plenty of introductory background context so the leading side must truncate before reaching the " +
      `${longPhrase} ` +
      "and after the phrase ends we include plenty of trailing rollout notes and verification details so the trailing side must also truncate cleanly.",
  });

  const excerpt = taskTextExcerpt(task, `"${longPhrase}"`);
  assert.ok(excerpt, "title lacks the phrase, so an excerpt is produced");
  assert.ok(excerpt.startsWith("…") && excerpt.endsWith("…"), `truncated on both sides: ${excerpt}`);
  assert.ok(excerpt.includes(longPhrase), `full quoted phrase survives truncation: ${excerpt}`);
  const html = renderToStaticMarkup(
    createElement(TaskTextExcerpt, { task, query: `"${longPhrase}"`, className: "bl-excerpt" }),
  );
  assert.ok(html.includes(`<mark class="bl-hit">${longPhrase}</mark>`));
});

test("Unicode case-folding matches, highlights, and excerpts consistently with exact source offsets", () => {
  const istanbulTask = mkTask({
    title: "Ship İstanbul project soon",
    intent: "Coordinate İstanbul   task rollout across regions.",
  });

  // Turkish capital dotted İ expands to two UTF-16 code units on lowercase (`i\u0307`).
  assert.equal(matchesBacklogSearch(istanbulTask, '"İstanbul project"'), true);
  assert.equal(matchesBacklogSearch(istanbulTask, '"İstanbul task"'), true);
  assert.equal(matchesBacklogSearch(istanbulTask, '"İstanbul soon"'), false);

  // Quoted-phrase highlight matches at exact original UTF-16 offsets despite the length expansion.
  assert.deepEqual(searchHighlights("Ship İstanbul project soon", '"İstanbul project"'), [
    { text: "Ship ", hit: false },
    { text: "İstanbul project", hit: true },
    { text: " soon", hit: false },
  ]);
  // Multi-space runs inside Unicode phrases also preserve exact original spans.
  assert.deepEqual(searchHighlights("Coordinate İstanbul   task rollout", '"İstanbul task"'), [
    { text: "Coordinate ", hit: false },
    { text: "İstanbul   task", hit: true },
    { text: " rollout", hit: false },
  ]);
  // A single-word match AFTER an expanding Unicode character is not shifted off by +1.
  assert.deepEqual(searchHighlights("İstanbul task", "task"), [
    { text: "İstanbul ", hit: false },
    { text: "task", hit: true },
  ]);
  // Intent excerpt finds and highlights a Unicode quoted phrase absent from the title.
  const excerpt = taskTextExcerpt(istanbulTask, '"İstanbul task"');
  assert.ok(excerpt, "title lacks the quoted phrase, so intent excerpt is shown");
  assert.match(excerpt, /İstanbul task/);
  const html = renderToStaticMarkup(
    createElement(TaskTextExcerpt, { task: istanbulTask, query: '"İstanbul task"', className: "bl-excerpt" }),
  );
  assert.match(html, /<mark class="bl-hit">İstanbul task<\/mark>/);

  // Context-sensitive Unicode case folding (Greek final sigma) and surrogate pairs keep exact offsets.
  assert.deepEqual(searchHighlights("Review ΟΣ release", '"ος release"'), [
    { text: "Review ", hit: false },
    { text: "ΟΣ release", hit: true },
  ]);
  assert.deepEqual(searchHighlights("Ship 🚀 launch now", '"🚀 launch"'), [
    { text: "Ship ", hit: false },
    { text: "🚀 launch", hit: true },
    { text: " now", hit: false },
  ]);
});
