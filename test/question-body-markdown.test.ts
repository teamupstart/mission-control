import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewItem } from "../src/shared/types.ts";
import { DECISION_CONTEXT_RULE, inputReviewBody } from "../src/shared/decision-asks.ts";
import { residentInstructionQuestion } from "../src/shared/resident-instructions.ts";
import { QuestionBody, questionLinkPath } from "../src/web/components/QuestionBody.tsx";
import { ClosedQuestionCard } from "../src/web/components/AskedQuestion.tsx";

function render(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

const BULLETED = "Two ways to ship this:\n\n- keep the old name\n- rename it everywhere\n\n## Found\n\nCI runs `npm test` only.";

test("a bulleted context renders as list items, headings and code", () => {
  const html = render(createElement(QuestionBody, { className: "question", text: BULLETED }));
  assert.match(html, /^<div class="question markdown question-markdown">/);
  assert.match(html, /<ul>\s*<li>keep the old name<\/li>\s*<li>rename it everywhere<\/li>\s*<\/ul>/);
  assert.match(html, /<h2>Found<\/h2>/);
  assert.match(html, /<code>npm test<\/code>/);
});

test("a plain-text body keeps its paragraphs and its line breaks", () => {
  const html = render(createElement(QuestionBody, {
    className: "question",
    text: "First line\nsecond line\n\nA new paragraph.",
  }));
  assert.match(html, /<p>First line<br\/>\s*second line<\/p>\s*<p>A new paragraph\.<\/p>/);
});

test("resident proposal passages keep whitespace and nested Markdown fences as literal text", () => {
  const original = "  Keep this indentation\n\n# Keep this literal";
  const replacement = "  Show this example:\n````sh\necho hello\n````\n\n- Keep this literal too";
  const { question } = residentInstructionQuestion({
    profileName: "Queue watcher",
    profileRevision: 1,
    personaName: null,
    summary: "",
    changes: [
      { target: "profile", title: "Update example", rationale: "", find: original, replace: replacement },
      { target: "profile", title: "Drop the old reminder", rationale: "", find: "**Obsolete**", replace: "" },
    ],
  });

  const html = render(createElement(QuestionBody, { className: "question", text: question }));
  const passages = [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((match) => match[1]);
  assert.deepEqual(passages, [`${original}\n`, `${replacement}\n`, "**Obsolete**\n"]);
  assert.match(html, /Drop the old reminder/);
});

test("raw HTML in a context is shown as text, never rendered", () => {
  const html = render(createElement(QuestionBody, { className: "question", text: "<b>bold</b> <script>x()</script>" }));
  assert.doesNotMatch(html, /<b>|<script>/);
});

test("checkout paths in a Markdown body still link to Files, and nothing else does", () => {
  const page = "docs/mockups/remind/snooze-chip.html";
  const paths = new Set([page]);
  const text = `- the leading option is \`${page}\`\n- see also docs/mockups/remind/missing.html`;
  const linked = render(createElement(QuestionBody, { className: "question", text, paths, onOpenPath: () => {} }));
  assert.equal(linked.match(/<a /g)?.length, 1, "only the listed path links");
  assert.match(linked, new RegExp(`<a[^>]*class="workspace-path"[^>]*>${page}</a>`));
  // No place to open it: no links at all, as before.
  const unlinked = render(createElement(QuestionBody, { className: "question", text, paths }));
  assert.doesNotMatch(unlinked, /<a /);
});

test("a link resolves to a checkout file only when the whole href names one", () => {
  const paths = new Set(["docs/plan.md", "Makefile"]);
  assert.equal(questionLinkPath("docs/plan.md", paths), "docs/plan.md");
  assert.equal(questionLinkPath("docs/plan.md:12", paths), "docs/plan.md");
  assert.equal(questionLinkPath("Makefile", paths), "Makefile");
  assert.equal(questionLinkPath("https://example.com/docs/plan.md", paths), null);
  assert.equal(questionLinkPath("docs/missing.md", paths), null);
});

test("the conversation's question card renders the same Markdown", () => {
  const question = "Which name should the parser keep?";
  const review: ReviewItem = {
    id: "r1",
    sessionId: "s1",
    kind: "input",
    title: question,
    body: inputReviewBody(question, BULLETED),
    status: "dismissed",
    createdAt: 1,
    resolvedAt: 2,
  } as ReviewItem;
  const on = render(createElement(ClosedQuestionCard, { review }));
  assert.match(on, /<div class="review-asked-question markdown question-markdown">/);
  assert.match(on, /<li>keep the old name<\/li>/);
});

test("the decision rule asks for Markdown context and prescribes no layout", () => {
  assert.ok(DECISION_CONTEXT_RULE.endsWith(" Write context as markdown."), DECISION_CONTEXT_RULE);
  assert.doesNotMatch(DECISION_CONTEXT_RULE, /bullet|heading|lead paragraph|file list/i);
});
