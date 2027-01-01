import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { EXTERNAL_LINK_RULE, WRITTEN_EXTERNAL_LINK_RULE } from "../src/shared/inbox-link-guidance.ts";
import {
  hasInlineExternalLink,
  parseInlineLinks,
  plainLinkText,
  safeExternalHref,
} from "../src/shared/inbox-links.ts";
import { CreateReviewSchema } from "../src/shared/protocol.ts";
import { asyncInputAnswer } from "../src/shared/async-input.ts";
import { inputReviewDisplayBody, requestInputReview } from "../src/shared/request-input.ts";
import { isRewordedRetry } from "../src/server/review-retry.ts";
import { workflowReviewDecision } from "../src/server/workflows/context.ts";
import { titleLine } from "../src/shared/title.ts";
import { inputReviewBodyText } from "../src/shared/decision-asks.ts";
import { replyTitle, type VoiceReplyItem } from "../src/shared/voice-replies.ts";
import type { ReportItem } from "../src/shared/reports.ts";
import type { PlanDecision, ReviewItem, Session } from "../src/shared/types.ts";
import { askChannelRedirect, operatorInputGuidance } from "../src/server/ask-channel-prompt.ts";
import { InlineLinks } from "../src/web/components/InlineLinks.tsx";
import { QuestionBody } from "../src/web/components/QuestionBody.tsx";
import { DecisionForm } from "../src/web/components/PlanDecisions.tsx";
import { ReportCard } from "../src/web/components/ReportCard.tsx";
import { ReportEntryCard } from "../src/web/components/ReportEntryCard.tsx";
import { ReplyCard, type InboxReplyControls } from "../src/web/components/ReplyCard.tsx";
import { SessionControlRequestCard } from "../src/web/components/SessionControlRequestCard.tsx";
import { ReviewAnswerCard } from "../src/web/components/ReviewAnswer.tsx";
import { ReviewCard } from "../src/web/components/ReviewModal.tsx";
import { AskedQuestionCard, ClosedQuestionCard } from "../src/web/components/AskedQuestion.tsx";
import { SnoozedInboxRow, SnoozedReviewCard } from "../src/web/components/ReviewSnooze.tsx";
import { tempDir } from "./temp-root.mjs";

function render(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

// ---- shared link parser & sanitization ----

test("safeExternalHref admits only http(s) URLs and rejects unsafe schemes or control chars", () => {
  assert.equal(safeExternalHref("https://github.com/org/repo/pull/42"), "https://github.com/org/repo/pull/42");
  assert.equal(safeExternalHref("http://docs.example.com/guide#sec"), "http://docs.example.com/guide#sec");
  assert.equal(safeExternalHref("  https://example.com/a  "), "https://example.com/a");
  assert.equal(safeExternalHref("javascript:alert(1)"), null);
  assert.equal(safeExternalHref("JAVASCRIPT:alert(1)"), null);
  assert.equal(safeExternalHref("data:text/html,<script>x</script>"), null);
  assert.equal(safeExternalHref("file:///etc/passwd"), null);
  assert.equal(safeExternalHref("vbscript:msgbox(1)"), null);
  assert.equal(safeExternalHref("//evil.example.com/path"), null);
  assert.equal(safeExternalHref("https://example.com/\nfoo"), null);
  assert.equal(safeExternalHref("https://"), null);
  assert.equal(safeExternalHref("http://"), null);
  assert.equal(safeExternalHref("https://[invalid"), null);
  assert.equal(safeExternalHref(""), null);
  assert.equal(safeExternalHref(null), null);
});

test("parseInlineLinks parses Markdown links, balanced parens, bare URLs, and blocks unsafe schemes", () => {
  assert.deepEqual(
    parseInlineLinks("Merge [PR #42](https://github.com/org/repo/pull/42) and check [Docs](https://en.wikipedia.org/wiki/Markdown_(markup))"),
    [
      { kind: "text", text: "Merge " },
      { kind: "link", label: "PR #42", href: "https://github.com/org/repo/pull/42" },
      { kind: "text", text: " and check " },
      { kind: "link", label: "Docs", href: "https://en.wikipedia.org/wiki/Markdown_(markup)" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("See https://github.com/org/repo/issues/9."),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "https://github.com/org/repo/issues/9", href: "https://github.com/org/repo/issues/9" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Avoid [click me](javascript:alert(1)) and [file](file:///etc/passwd) and arr[0](x)"),
    [
      { kind: "text", text: "Avoid " },
      { kind: "blocked", label: "click me" },
      { kind: "text", text: " and " },
      { kind: "blocked", label: "file" },
      { kind: "text", text: " and arr[0](x)" },
    ],
  );
  // CommonMark angle-bracket destinations, optional titles, autolinks, and blocked variants.
  assert.deepEqual(
    parseInlineLinks(
      'Read [API guide](<https://docs.example.com/api>), ' +
      '[Ref](https://docs.example.com/ref "API reference"), ' +
      "[Notes](https://docs.example.com/notes 'Single title'), " +
      "[Spec](https://docs.example.com/spec (Paren title)), " +
      '[Both](<https://docs.example.com/a_(b)> "Title (v2)"), ' +
      "<https://docs.example.com/auto>, " +
      "and skip [bad1](<javascript:alert(1)>) and [bad2](javascript:alert(2) \"click\").",
    ),
    [
      { kind: "text", text: "Read " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/api" },
      { kind: "text", text: ", " },
      { kind: "link", label: "Ref", href: "https://docs.example.com/ref" },
      { kind: "text", text: ", " },
      { kind: "link", label: "Notes", href: "https://docs.example.com/notes" },
      { kind: "text", text: ", " },
      { kind: "link", label: "Spec", href: "https://docs.example.com/spec" },
      { kind: "text", text: ", " },
      { kind: "link", label: "Both", href: "https://docs.example.com/a_(b)" },
      { kind: "text", text: ", " },
      { kind: "link", label: "https://docs.example.com/auto", href: "https://docs.example.com/auto" },
      { kind: "text", text: ", and skip " },
      { kind: "blocked", label: "bad1" },
      { kind: "text", text: " and " },
      { kind: "blocked", label: "bad2" },
      { kind: "text", text: "." },
    ],
  );
  assert.equal(hasInlineExternalLink("[API guide](<https://docs.example.com/api>)"), true);
  assert.equal(hasInlineExternalLink('[API guide](https://docs.example.com/api "API reference")'), true);
  assert.equal(hasInlineExternalLink("[bad](<javascript:alert(1)>)"), false);
});

test("parseInlineLinks decodes CommonMark character references, escaped delimiters, and rejects malformed boundaries", () => {
  // HTML character references in destination and label, plus post-decode safety validation.
  assert.deepEqual(
    parseInlineLinks("[API guide](https://docs.example.com/api?version=2&amp;format=json)"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api?version=2&format=json" }],
  );
  assert.deepEqual(
    parseInlineLinks('[API &amp; SDK](<https://docs.example.com/api?a=1&#38;b=2&#x26;c=3> "Docs")'),
    [{ kind: "link", label: "API & SDK", href: "https://docs.example.com/api?a=1&b=2&c=3" }],
  );
  assert.deepEqual(
    parseInlineLinks("[a \\&amp; b](https://docs.example.com/api?x=1\\&amp;y=2)"),
    [{ kind: "link", label: "a &amp; b", href: "https://docs.example.com/api?x=1&amp;y=2" }],
  );
  assert.deepEqual(
    parseInlineLinks("Block [e1](&#106;avascript:alert(1)) and [e2](javascript&colon;alert(2))"),
    [
      { kind: "text", text: "Block " },
      { kind: "blocked", label: "e1" },
      { kind: "text", text: " and " },
      { kind: "blocked", label: "e2" },
    ],
  );
  assert.equal(
    parseInlineLinks("[ctrl](https://docs.example.com/a&#10;b)").some((s) => s.kind === "link"),
    false,
    "control character decoded from entity is rejected",
  );

  // Escaped delimiters in label, destination, and title.
  assert.deepEqual(
    parseInlineLinks("[API \\[v2\\]](https://docs.example.com/a\\(1\\))"),
    [{ kind: "link", label: "API [v2]", href: "https://docs.example.com/a(1)" }],
  );
  assert.deepEqual(
    parseInlineLinks('[API guide](https://docs.example.com/api "Say \\"hi\\"")'),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[API guide](<https://docs.example.com/a\\>b>)"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/a>b" }],
  );

  // Code spans containing closing brackets inside link labels stay part of the descriptive label.
  assert.deepEqual(
    parseInlineLinks("Check [Read the `]` syntax guide](https://docs.example.com/syntax) now"),
    [
      { kind: "text", text: "Check " },
      { kind: "link", label: "Read the ] syntax guide", href: "https://docs.example.com/syntax" },
      { kind: "text", text: " now" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Check [Read the `` `]` `` guide](https://docs.example.com/syntax) and [bad `]`](javascript:alert(1))"),
    [
      { kind: "text", text: "Check " },
      { kind: "link", label: "Read the `]` guide", href: "https://docs.example.com/syntax" },
      { kind: "text", text: " and " },
      { kind: "blocked", label: "bad ]" },
    ],
  );
  assert.equal(
    plainLinkText("Check [Read the `]` syntax guide](https://docs.example.com/syntax)"),
    "Check Read the ] syntax guide",
  );

  // Valid Markdown links spanning a line break preserve descriptive labels and destinations, while blocking unsafe targets.
  assert.deepEqual(
    parseInlineLinks("[API guide](\nhttps://docs.example.com/api)"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[API\nguide](https://docs.example.com/api)"),
    [{ kind: "link", label: "API\nguide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[API  \nguide](https://docs.example.com/api)"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[API\\\nguide](https://docs.example.com/api)"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[bad](\njavascript:alert(1))"),
    [{ kind: "blocked", label: "bad" }],
  );
  assert.equal(
    plainLinkText("[API guide](\nhttps://docs.example.com/api)"),
    "API guide",
  );

  // Standalone code spans containing URLs stay literal even when no `[` or `<` appears on the line.
  assert.deepEqual(
    parseInlineLinks("Only `https://docs.example.com/literal` here"),
    [{ kind: "text", text: "Only `https://docs.example.com/literal` here" }],
  );
  assert.deepEqual(
    parseInlineLinks("Use `https://docs.example.com/literal` or https://docs.example.com/live"),
    [
      { kind: "text", text: "Use `https://docs.example.com/literal` or " },
      { kind: "link", label: "https://docs.example.com/live", href: "https://docs.example.com/live" },
    ],
  );

  // Reference-style Markdown links (full, collapsed, shortcut, leading/trailing definitions, and unsafe targets).
  assert.deepEqual(
    parseInlineLinks("[API guide][api]\n\n[api]: https://docs.example.com/api"),
    [{ kind: "link", label: "API guide", href: "https://docs.example.com/api" }],
  );
  assert.deepEqual(
    parseInlineLinks("[api]: https://docs.example.com/api\n\nSee [API guide][api]."),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/api" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks(
      'See [API guide][api], [Guide][], and [Shortcut].\n\n' +
      '[api]: <https://docs.example.com/api?a=1&amp;b=2> "API"\n' +
      "[guide]: https://docs.example.com/guide\n" +
      "[shortcut]: https://docs.example.com/shortcut",
    ),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/api?a=1&b=2" },
      { kind: "text", text: ", " },
      { kind: "link", label: "Guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: ", and " },
      { kind: "link", label: "Shortcut", href: "https://docs.example.com/shortcut" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Avoid [bad][x].\n\n[x]: javascript:alert(1)"),
    [
      { kind: "text", text: "Avoid " },
      { kind: "blocked", label: "bad" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks(
      "See [API guide][dup].\n\n" +
      "[dup]: https://docs.example.com/first\n" +
      "[dup]: https://docs.example.com/second",
    ),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/first" },
      { kind: "text", text: "." },
    ],
  );
  // External links containing inline or reference-style images preserve image alt text in the descriptive label.
  assert.deepEqual(
    parseInlineLinks(
      "Check [![CI badge][badge] Status](https://ci.example.com/runs/1).\n\n" +
      "[badge]: https://img.example.com/ci.svg",
    ),
    [
      { kind: "text", text: "Check " },
      { kind: "link", label: "CI badge Status", href: "https://ci.example.com/runs/1" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Check [![Build badge](https://img.example.com/build.svg) logs](https://ci.example.com/runs/2)."),
    [
      { kind: "text", text: "Check " },
      { kind: "link", label: "Build badge logs", href: "https://ci.example.com/runs/2" },
      { kind: "text", text: "." },
    ],
  );
  // Inline HTML inside link labels: <br> preserves word boundary, formatting tags stay out of visible text, and backticked HTML stays literal code.
  assert.deepEqual(
    parseInlineLinks("Read [API<br>guide](https://docs.example.com/api) and [API<br/>ref](https://docs.example.com/ref)."),
    [
      { kind: "text", text: "Read " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/api" },
      { kind: "text", text: " and " },
      { kind: "link", label: "API ref", href: "https://docs.example.com/ref" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Read [<b>API</b> <em>guide</em>](https://docs.example.com/api) and [API `<br>` guide](https://docs.example.com/code)."),
    [
      { kind: "text", text: "Read " },
      { kind: "link", label: "API guide", href: "https://docs.example.com/api" },
      { kind: "text", text: " and " },
      { kind: "link", label: "API <br> guide", href: "https://docs.example.com/code" },
      { kind: "text", text: "." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("Unmatched [foo][bar] and [note]: see above"),
    [{ kind: "text", text: "Unmatched [foo][bar] and [note]: see above" }],
  );
  assert.equal(
    plainLinkText("[API guide][api]\n\n[api]: https://docs.example.com/api"),
    "API guide",
  );

  // Removing a closing delimiter from a destination or title must not produce an anchor with the Markdown label.
  assert.deepEqual(
    parseInlineLinks('[API guide](https://docs.example.com/api "unclosed)'),
    [
      { kind: "text", text: "[API guide](" },
      { kind: "link", label: "https://docs.example.com/api", href: "https://docs.example.com/api" },
      { kind: "text", text: ' "unclosed)' },
    ],
  );
  for (const malformed of [
    "[API guide](<https://docs.example.com/api)",
    "[API guide](https://docs.example.com/a(1)",
    "[API guide](https://docs.example.com/api 'unclosed)",
    "[API guide](https://docs.example.com/api (unclosed)",
  ]) {
    const segments = parseInlineLinks(malformed);
    assert.equal(
      segments.some((s) => s.kind === "link" && s.label === "API guide"),
      false,
      `malformed link must not produce an anchor labeled "API guide": ${malformed}`,
    );
  }

  // Bare URLs with balanced vs unmatched trailing parentheses and brackets keep exact destinations and surrounding text.
  assert.deepEqual(
    parseInlineLinks("(See https://en.wikipedia.org/wiki/Markdown_(markup))"),
    [
      { kind: "text", text: "(See " },
      { kind: "link", label: "https://en.wikipedia.org/wiki/Markdown_(markup)", href: "https://en.wikipedia.org/wiki/Markdown_(markup)" },
      { kind: "text", text: ")" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("[See https://docs.example.com/a[1]]"),
    [
      { kind: "text", text: "[See " },
      { kind: "link", label: "https://docs.example.com/a[1]", href: "https://docs.example.com/a[1]" },
      { kind: "text", text: "]" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("See https://docs.example.com/guide)."),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "https://docs.example.com/guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: ")." },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("See https://docs.example.com/guide]."),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "https://docs.example.com/guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: "]." },
    ],
  );
  // Long runs of unmatched trailing delimiters trim in linear time while preserving balanced pairs.
  const longTrailing = ")".repeat(20_000) + "]".repeat(20_000);
  assert.deepEqual(
    parseInlineLinks(`See https://docs.example.com/a(1)${longTrailing}`),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "https://docs.example.com/a(1)", href: "https://docs.example.com/a(1)" },
      { kind: "text", text: longTrailing },
    ],
  );
  // Repeated malformed bare-URL candidates advance past each failed token in linear time while
  // still linking a valid URL that follows.
  const repeatedMalformed = "https://[".repeat(5_000);
  assert.deepEqual(
    parseInlineLinks(`${repeatedMalformed} https://docs.example.com/ok`),
    [
      { kind: "text", text: `${repeatedMalformed} ` },
      { kind: "link", label: "https://docs.example.com/ok", href: "https://docs.example.com/ok" },
    ],
  );
  // Unicode whitespace (including U+00A0 NBSP and U+0085 NEXT LINE) and closing smart quotes
  // terminate bare URLs cleanly while preserving surrounding characters verbatim.
  assert.deepEqual(
    parseInlineLinks("See https://docs.example.com/guide\u00a0for details"),
    [
      { kind: "text", text: "See " },
      { kind: "link", label: "https://docs.example.com/guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: "\u00a0for details" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("See \u201chttps://docs.example.com/guide\u201d for details"),
    [
      { kind: "text", text: "See \u201c" },
      { kind: "link", label: "https://docs.example.com/guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: "\u201d for details" },
    ],
  );
  assert.deepEqual(
    parseInlineLinks("https://docs.example.com/guide\u0085for details"),
    [
      { kind: "link", label: "https://docs.example.com/guide", href: "https://docs.example.com/guide" },
      { kind: "text", text: "\u0085for details" },
    ],
  );
  // Inline HTML attributes stay literal text so attribute URLs never become anchors, while
  // adjacent descriptive Markdown links still render clickable.
  assert.deepEqual(
    parseInlineLinks(
      '<span title="https://docs.example.com/old">Release checklist</span> and [PR #42](https://github.com/org/repo/pull/42)',
    ),
    [
      { kind: "text", text: '<span title="https://docs.example.com/old">Release checklist</span> and ' },
      { kind: "link", label: "PR #42", href: "https://github.com/org/repo/pull/42" },
    ],
  );

  // Malformed HTTP(S) URLs fail URL validation and produce no link segments.
  for (const broken of ["[Broken](https://)", "Visit https:// now", "Visit http:// now"]) {
    assert.equal(
      parseInlineLinks(broken).some((s) => s.kind === "link"),
      false,
      `malformed URL must not produce a link: ${broken}`,
    );
  }
});

test("plainLinkText strips Markdown link destinations while leaving plain text and code intact", () => {
  assert.equal(
    plainLinkText("Should we merge [PR #42](https://github.com/org/repo/pull/42)?"),
    "Should we merge PR #42?",
  );
  assert.equal(
    plainLinkText('Review [API guide](<https://docs.example.com/api>) and [Ref](https://docs.example.com/ref "API reference")'),
    "Review API guide and Ref",
  );
  assert.equal(plainLinkText("Plain question with arr[0](x)"), "Plain question with arr[0](x)");
  assert.equal(plainLinkText("Avoid [bad](javascript:alert(1)) and [bad2](<javascript:alert(2)>)"), "Avoid bad and bad2");
});

test("requestInputReview keeps linked questions clickable in the body and readable in the heading", () => {
  const question = "Merge [PR #42](https://github.com/org/repo/pull/42) now?";
  const review = requestInputReview({ question });
  assert.equal(review.title, "Merge PR #42 now?");
  assert.equal(review.question, question, "open-ended review stores original Markdown in question");
  assert.equal(review.body, question);
  assert.equal(inputReviewBodyText(review.title, review.body), question, "full linked question renders in body");

  // Structured ask keeps its single authoritative Markdown question in `decisions[0].question`,
  // carries submitted `context` separately in `body` with `bodyIsContext: true`, and leaves `question` undefined.
  const structured = requestInputReview({
    question,
    context: "Checks passed on [CI #9](https://ci.example.com/9).",
    options: [{ label: "Merge" }, { label: "Wait" }],
  });
  assert.equal(structured.question, undefined);
  assert.equal(structured.bodyIsContext, true);
  assert.equal(structured.decisions?.[0]?.question, question);
  assert.equal(structured.body, "Checks passed on [CI #9](https://ci.example.com/9).");
  // Active card body derives the displayed question from `decisions[0].question` + separate context,
  // and keeps legacy `question\n\ncontext` bodies (without `bodyIsContext`) working without duplicating.
  assert.equal(
    inputReviewDisplayBody({
      kind: "input",
      title: structured.title,
      body: structured.body,
      bodyIsContext: structured.bodyIsContext,
      decisions: structured.decisions ?? null,
    }),
    `${question}\n\nChecks passed on [CI #9](https://ci.example.com/9).`,
  );
  assert.equal(
    inputReviewDisplayBody({
      kind: "input",
      title: structured.title,
      body: `${question}\n\nChecks passed on [CI #9](https://ci.example.com/9).`,
      decisions: structured.decisions ?? null,
    }),
    `${question}\n\nChecks passed on [CI #9](https://ci.example.com/9).`,
  );
  assert.equal(
    inputReviewDisplayBody({
      kind: "input",
      title: "Merge PR #42 now?",
      body: "Merge PR #42 now?",
      decisions: [{ id: "q", question: "Merge PR #42 now?", options: [{ id: "o0", label: "Yes" }] }],
    }),
    "",
    "legacy equal plain structured title and decision question do not duplicate beneath heading",
  );

  // On new structured asks (`bodyIsContext: true`), submitted context that repeats the linked
  // question (either verbatim or as its opening paragraph) is preserved intact, never stripped.
  const exactRepeatContext = requestInputReview({
    question,
    context: question,
    options: [{ label: "Merge" }, { label: "Wait" }],
  });
  assert.equal(
    inputReviewDisplayBody({
      kind: "input",
      title: exactRepeatContext.title,
      body: exactRepeatContext.body,
      bodyIsContext: exactRepeatContext.bodyIsContext,
      decisions: exactRepeatContext.decisions ?? null,
    }),
    `${question}\n\n${question}`,
  );
  const leadingParaRepeat = `${question}\n\nExtra details in [Issue #7](https://github.com/org/repo/issues/7).`;
  const leadingParaRepeatAsk = requestInputReview({
    question,
    context: leadingParaRepeat,
    options: [{ label: "Merge" }, { label: "Wait" }],
  });
  assert.equal(
    inputReviewDisplayBody({
      kind: "input",
      title: leadingParaRepeatAsk.title,
      body: leadingParaRepeatAsk.body,
      bodyIsContext: leadingParaRepeatAsk.bodyIsContext,
      decisions: leadingParaRepeatAsk.decisions ?? null,
    }),
    `${question}\n\n${leadingParaRepeat}`,
  );

  // CreateReviewSchema accepts open-ended `input` reviews with `question`, accepts structured
  // `request_input` reviews with `bodyIsContext: true`, rejects `question` on structured or
  // non-`input` reviews, and rejects `bodyIsContext: true` on non-structured reviews.
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "input",
      title: review.title,
      question: review.question,
      body: review.body,
    }).success,
    true,
  );
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "input",
      title: structured.title,
      body: structured.body,
      bodyIsContext: true,
      decisions: structured.decisions,
    }).success,
    true,
  );
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "input",
      title: structured.title,
      question: "Different [PR #99](https://github.com/org/repo/pull/99)?",
      body: structured.body,
      decisions: structured.decisions,
    }).success,
    false,
  );
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "plan-decisions",
      title: "Plan",
      question: "Not allowed on plan-decisions",
      body: "# Plan",
      decisions: structured.decisions,
    }).success,
    false,
  );
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "input",
      title: review.title,
      body: review.body,
      bodyIsContext: true,
    }).success,
    false,
  );

  // Explicit `question` satisfies the input answerability check even when legacy `body`/`title` are blank.
  assert.equal(
    CreateReviewSchema.safeParse({
      kind: "input",
      title: " ",
      question: "Which release should ship?",
      body: "",
    }).success,
    true,
  );
  // Workflow decisions preserve the full structured Markdown question (including its URL) alongside context.
  const workflowDecision = workflowReviewDecision({
    id: "rev-workflow-structured",
    sessionId: "sdk:1",
    kind: "input",
    title: structured.title,
    body: structured.body,
    bodyIsContext: true,
    decisions: structured.decisions,
    status: "answered",
    response: "Merge",
    createdAt: 1,
    resolvedAt: 2,
  });
  assert.ok(workflowDecision.decision.includes(question));
  assert.ok(workflowDecision.decision.includes("Checks passed on [CI #9](https://ci.example.com/9)."));

  // `asyncInputAnswer` delivers BOTH the structured question and its separate context.
  const deliveredAnswer = asyncInputAnswer({
    id: "rev-async-structured",
    sessionId: "sdk:1",
    kind: "input",
    title: structured.title,
    body: structured.body,
    bodyIsContext: true,
    decisions: structured.decisions,
    status: "answered",
    response: "Merge",
    createdAt: 1_000,
    resolvedAt: 61_000,
  }, 61_000);
  assert.ok(
    deliveredAnswer.includes(`Question and context:\n${question}\n\nChecks passed on [CI #9](https://ci.example.com/9).`),
    deliveredAnswer,
  );

  // `isRewordedRetry` inspects structured `decisions[0].question` (not just context `body`) so
  // changing a build number in the question prevents withdrawing an unanswered card even when the
  // rewording exceeds `editedQuestion`'s small-edit limits.
  const olderBuildAsk = requestInputReview({
    question: "Should we deploy Build 41 to production after the smoke tests finish?",
    context: "Staging rollout is healthy and ready for the next release window.",
    options: [{ label: "Deploy" }, { label: "Hold" }],
  });
  const newerBuildAsk = requestInputReview({
    question: "The earlier request timed out. Please confirm whether Build 42 should go out once smoke verification finishes completely.",
    context: "Staging rollout is healthy and ready for the next release window.",
    options: [{ label: "Deploy" }, { label: "Hold" }],
  });
  const baseReview = { sessionId: "sdk:1", status: "pending" as const, response: null, createdAt: 1, resolvedAt: null };
  assert.equal(
    isRewordedRetry(
      { ...baseReview, id: "rev-build-41", ...olderBuildAsk },
      { ...baseReview, id: "rev-build-42", ...newerBuildAsk },
    ),
    false,
  );

  // Standalone image references and their definitions stay literal and never produce clickable links,
  // while linked image references still render clickable with image alt text as the label.
  const standaloneImageRef = "Status ![CI][badge]\n\n[badge]: https://img.example.com/ci.svg";
  assert.equal(hasInlineExternalLink(standaloneImageRef), false);
  assert.deepEqual(parseInlineLinks(standaloneImageRef), [{ kind: "text", text: standaloneImageRef }]);
  assert.deepEqual(
    parseInlineLinks("[![CI][badge]](https://ci.example.com/run)\n\n[badge]: https://img.example.com/ci.svg"),
    [{ kind: "link", label: "CI", href: "https://ci.example.com/run" }],
  );

  const plain = "Merge PR #42 now?";
  const plainReview = requestInputReview({ question: plain });
  assert.equal(plainReview.title, plain);
  assert.equal(inputReviewBodyText(plainReview.title, plainReview.body), "", "plain short question is not duplicated");
});

test("replyTitle renders Markdown link labels cleanly for Inbox list rows", () => {
  assert.equal(
    replyTitle("Opened [PR #99](https://github.com/org/repo/pull/99) with the fix.\n\nDetails follow."),
    "Opened PR #99 with the fix.",
  );
  assert.equal(
    replyTitle("Opened [PR #99](\nhttps://github.com/org/repo/pull/99) with the fix.\n\nDetails follow."),
    "Opened PR #99 with the fix.",
  );
  assert.equal(
    replyTitle("Opened [PR #99][pr] with the fix.\n\n[pr]: https://github.com/org/repo/pull/99"),
    "Opened PR #99 with the fix.",
  );
  assert.equal(
    replyTitle("Opened [Release\nchecklist](https://docs.example.com/release) for review.\n\nDetails follow."),
    "Opened Release checklist for review.",
  );
});

// ---- shared harness & MCP guidance ----

test("shared operatorInputGuidance carries the external link rule for every harness tool naming", () => {
  const plain = operatorInputGuidance();
  assert.ok(plain.includes(EXTERNAL_LINK_RULE), plain);
  assert.match(plain, /`request_input`, `request_plan_decisions`, `post_report`, and written replies paired with `spoken_reply`/);

  const claude = askChannelRedirect("mission-control");
  assert.ok(claude.includes(EXTERNAL_LINK_RULE), claude);
  assert.ok(claude.includes("`mcp__mission-control__post_report`"));
  assert.ok(claude.includes("`mcp__mission-control__spoken_reply`"));
});

const home = tempDir("inbox-external-links-");
const client = new Client({ name: "inbox-external-links", version: "1" });
before(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: {
      ...process.env,
      MISSION_HOME: home,
      HARNESS_HOME: home,
      MISSION_API_TOKEN: "stub-token",
      MISSION_PORT: "1",
      MISSION_SESSION_ID: "sdk:inbox-external-links",
    } as Record<string, string>,
    stderr: "pipe",
  }));
});
after(async () => {
  await client.close();
  rmSync(home, { recursive: true, force: true });
});

test("MCP server instructions and all Inbox submission tools consistently state the external link rule", async () => {
  const instructions = client.getInstructions() ?? "";
  assert.ok(instructions.includes(EXTERNAL_LINK_RULE), instructions);

  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of [
    "request_input",
    "request_plan_decisions",
    "post_report",
    "spoken_reply",
    "request_session_control",
  ]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} is registered`);
    assert.ok(tool.description?.includes(EXTERNAL_LINK_RULE), `${name} carries EXTERNAL_LINK_RULE`);
  }

  const fieldProp = (toolName: string, field: string): string => {
    const tool = byName.get(toolName);
    const props = (tool?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties ?? {};
    return String(props[field]?.description ?? "");
  };
  for (const [toolName, field] of [
    ["request_session_control", "reason"],
    ["request_plan_decisions", "plan"],
    ["request_input", "context"],
    ["post_report", "body"],
    ["spoken_reply", "writtenAnswer"],
  ] as const) {
    assert.ok(
      fieldProp(toolName, field).includes(WRITTEN_EXTERNAL_LINK_RULE),
      `${toolName}.${field} reuses WRITTEN_EXTERNAL_LINK_RULE`,
    );
  }
  assert.match(fieldProp("spoken_reply", "takeaway"), /no links, URLs/i);
  assert.match(fieldProp("spoken_reply", "spokenAnswer"), /no links, URLs/i);
});

// ---- Inbox view rendering & safe link handling ----

test("InlineLinks renders safe clickable anchors and drops active-content schemes", () => {
  const html = render(createElement(InlineLinks, {
    text: "Review [PR #42](https://github.com/org/repo/pull/42) and ignore [bad](javascript:alert(1)).",
  }));
  assert.match(
    html,
    /<a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>/,
  );
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /ignore bad\./);
});

test("QuestionBody renders descriptive Markdown links and neutralizes unsafe links", () => {
  const html = render(createElement(QuestionBody, {
    className: "question",
    text: "See [Issue #18](https://github.com/org/repo/issues/18) and [bad](javascript:alert(1)).",
  }));
  assert.match(
    html,
    /<a href="https:\/\/github\.com\/org\/repo\/issues\/18" target="_blank" rel="noreferrer noopener"[^>]*>Issue #18<\/a>/,
  );
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /href=""/);
});

test("DecisionForm renders clickable links in decision questions, option labels and details", () => {
  const decisions: PlanDecision[] = [{
    id: "strategy",
    question: "Follow [RFC #7](<https://docs.example.com/rfc/7>) or keep current behavior?",
    options: [
      {
        id: "rfc",
        label: 'Adopt [PR #101](https://github.com/org/repo/pull/101 "Migration PR")',
        detail: 'Matches [API docs](https://docs.example.com/api); avoids [bad](javascript:alert(1)) and keeps <span title="https://docs.example.com/old">Release checklist</span> inert',
        recommended: true,
      },
      { id: "keep", label: "Keep current behavior" },
    ],
  }];
  const html = render(createElement(DecisionForm, { decisions, busy: false, onSubmit: () => {} }));
  assert.match(html, /href="https:\/\/docs\.example\.com\/rfc\/7" target="_blank" rel="noreferrer noopener"[^>]*>RFC #7<\/a>/);
  assert.match(html, /href="https:\/\/github\.com\/org\/repo\/pull\/101" target="_blank" rel="noreferrer noopener"[^>]*>PR #101<\/a>/);
  assert.match(html, /href="https:\/\/docs\.example\.com\/api" target="_blank" rel="noreferrer noopener"[^>]*>API docs<\/a>/);
  assert.doesNotMatch(html, /href="https:\/\/docs\.example\.com\/old"/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /Migration PR/);
});

test("ReportCard renders Markdown links in body, keeps http(s) report.url, and drops unsafe report.url", () => {
  const baseReport: ReportItem = {
    id: "r-1",
    sessionId: "s-1",
    taskId: null,
    repository: "/repo",
    author: { key: "session:s-1", name: "Scout", residentProfileId: null },
    title: "Findings for [PR #55](https://github.com/org/repo/pull/55)",
    body: "Checked [PR #55](https://github.com/org/repo/pull/55) against [Release guide](https://docs.example.com/release).",
    url: "https://github.com/org/repo/pull/55",
    document: null,
    rootId: "r-1",
    version: 1,
    supersededBy: null,
    createdAt: 1000,
    rootCreatedAt: 1000,
    openedAt: null,
    readAt: null,
    readBy: null,
    followUpTaskId: null,
    announcedAs: null,
    announcedAt: null,
    countedInDigestAt: null,
    publishedArchiveKey: null,
  };
  const noop = async () => null;
  const html = render(createElement(ReportCard, {
    report: baseReport,
    open: true,
    target: { kind: "gone-no-repository" },
    onToggle: () => {},
    onMarkRead: () => {},
    onReply: noop,
    onFollowUp: noop,
    onOpenDocument: () => {},
    onPublish: () => {},
    onOpenArchive: () => {},
    now: 2000,
  }));
  assert.match(html, /aria-label="Report: Findings for PR #55, from Scout"/);
  assert.match(html, /href="https:\/\/github\.com\/org\/repo\/pull\/55" target="_blank" rel="noreferrer noopener"[^>]*>PR #55<\/a>/);
  assert.match(html, /href="https:\/\/docs\.example\.com\/release" target="_blank" rel="noreferrer noopener"[^>]*>Release guide<\/a>/);
  assert.match(html, /<p class="agent-report-link">.*href="https:\/\/github\.com\/org\/repo\/pull\/55"/);

  const unsafeHtml = render(createElement(ReportCard, {
    report: { ...baseReport, url: "javascript:alert(1)" },
    open: true,
    target: { kind: "gone-no-repository" },
    onToggle: () => {},
    onMarkRead: () => {},
    onReply: noop,
    onFollowUp: noop,
    onOpenDocument: () => {},
    onPublish: () => {},
    onOpenArchive: () => {},
    now: 2000,
  }));
  assert.doesNotMatch(unsafeHtml, /javascript:/i);
  assert.doesNotMatch(unsafeHtml, /agent-report-link/);

  const titleOnlyReport: ReportItem = {
    ...baseReport,
    title: "Summary for [PR #77](https://github.com/org/repo/pull/77)",
    body: "All checks passed without further action.",
    url: null,
  };
  const cardTitleOnly = render(createElement(ReportCard, {
    report: titleOnlyReport,
    open: true,
    target: { kind: "gone-no-repository" },
    onToggle: () => {},
    onMarkRead: () => {},
    onReply: noop,
    onFollowUp: noop,
    onOpenDocument: () => {},
    onPublish: () => {},
    onOpenArchive: () => {},
    now: 2000,
  }));
  assert.match(cardTitleOnly, /<button[^>]*class="agent-report-toggle"[^>]*>.*?Summary for PR #77.*?<\/button>/);
  assert.match(cardTitleOnly, /agent-report-title-links.*href="https:\/\/github\.com\/org\/repo\/pull\/77" target="_blank" rel="noreferrer noopener"[^>]*>PR #77<\/a>/);

  const entryTitleOnly = render(createElement(ReportEntryCard, {
    report: titleOnlyReport,
    open: true,
    onToggle: () => {},
    onMarkRead: noop,
    onOpenDocument: () => {},
  }));
  assert.match(entryTitleOnly, /<button[^>]*class="agent-report-toggle"[^>]*>.*?Summary for PR #77.*?<\/button>/);
  assert.match(entryTitleOnly, /agent-report-title-links.*href="https:\/\/github\.com\/org\/repo\/pull\/77" target="_blank" rel="noreferrer noopener"[^>]*>PR #77<\/a>/);

  const entryWithSafeAttachment = render(createElement(ReportEntryCard, {
    report: { ...titleOnlyReport, url: "https://github.com/org/repo/pull/77" },
    open: true,
    onToggle: () => {},
    onMarkRead: noop,
    onOpenDocument: () => {},
  }));
  assert.match(
    entryWithSafeAttachment,
    /<p class="agent-report-link">.*href="https:\/\/github\.com\/org\/repo\/pull\/77" target="_blank" rel="noreferrer noopener"/,
  );

  const entryWithUnsafeAttachment = render(createElement(ReportEntryCard, {
    report: { ...titleOnlyReport, url: "javascript:alert(1)" },
    open: true,
    onToggle: () => {},
    onMarkRead: noop,
    onOpenDocument: () => {},
  }));
  assert.doesNotMatch(entryWithUnsafeAttachment, /agent-report-link/);
  assert.doesNotMatch(entryWithUnsafeAttachment, /javascript:/i);

  const plainEntry = render(createElement(ReportEntryCard, {
    report: { ...titleOnlyReport, title: "Plain title with [bad](javascript:alert(1))" },
    open: true,
    onToggle: () => {},
    onMarkRead: noop,
    onOpenDocument: () => {},
  }));
  assert.doesNotMatch(plainEntry, /agent-report-title-links/);
  assert.doesNotMatch(plainEntry, /javascript:/i);
});

test("ReplyCard renders clickable Markdown links in the written reply body", () => {
  const reply: VoiceReplyItem = {
    id: "req-1",
    sessionId: "s-1",
    taskId: null,
    repository: "/repo",
    author: { key: "session:s-1", name: "Finch", residentProfileId: null },
    voiceId: "v1",
    channel: "voice",
    text: "CI is green on [PR #88](https://github.com/org/repo/pull/88). See [Test logs](https://ci.example.com/runs/88).",
    truncated: false,
    playable: true,
    filedAt: 1000,
    followUpTaskId: null,
  };
  const controls: InboxReplyControls = {
    targetFor: () => ({ kind: "gone-no-repository" }),
    onReply: async () => null,
    onFollowUp: async () => null,
    onMarkRead: async () => null,
    onPlay: async () => null,
    onMute: async () => null,
    playing: () => null,
    voiceRevision: 0,
    playUnavailable: async () => null,
  };
  const html = render(createElement(ReplyCard, { reply, controls }));
  assert.match(html, /aria-label="Reply: CI is green on PR #88\. See Test logs\., from Finch"/);
  assert.match(html, /href="https:\/\/github\.com\/org\/repo\/pull\/88" target="_blank" rel="noreferrer noopener"[^>]*>PR #88<\/a>/);
  assert.match(html, /href="https:\/\/ci\.example\.com\/runs\/88" target="_blank" rel="noreferrer noopener"[^>]*>Test logs<\/a>/);
});

test("SessionControlRequestCard renders safe clickable Markdown links in reason", () => {
  const html = render(createElement(SessionControlRequestCard, {
    sessionId: "s-1",
    request: {
      id: "scr-1",
      reason: "Need to coordinate [PR #12](https://github.com/org/repo/pull/12) and ignore [xss](javascript:alert(1)).",
      requestedAt: 1000,
    },
  }));
  assert.match(html, /href="https:\/\/github\.com\/org\/repo\/pull\/12" target="_blank" rel="noreferrer noopener"[^>]*>PR #12<\/a>/);
  assert.doesNotMatch(html, /javascript:/i);
});

test("ReviewAnswerCard and AskedQuestionCard render inline links cleanly", () => {
  // Distinct links in title, decision question (different from title so review-answer-q renders),
  // option label, and option detail verify each rendered field independently.
  const review: ReviewItem = {
    id: "rev-1",
    sessionId: "s-1",
    kind: "plan-decisions",
    title: "Rollout [Plan #30](https://docs.example.com/plan/30)",
    body: "Rollout [Plan #30](https://docs.example.com/plan/30)",
    meanwhile: "Watching [CI run](https://ci.example.com/33)",
    status: "answered",
    response: null,
    createdAt: 1000,
    resolvedAt: 2000,
    decisions: [{
      id: "q",
      question: "Approve [RFC #31](https://docs.example.com/rfc/31)?",
      options: [{
        id: "o0",
        label: "Merge [PR #32](https://github.com/org/repo/pull/32)",
        detail: "Checks in [CI #33](https://ci.example.com/33) passed",
      }],
    }],
    selections: [{ decisionId: "q", selected: ["o0"], other: null }],
  };
  const answerHtml = render(createElement(ReviewAnswerCard, { review }));
  assert.match(
    answerHtml,
    /<span class="review-answer-title"[^>]*>Rollout <a class="inline-ext-link" href="https:\/\/docs\.example\.com\/plan\/30" target="_blank" rel="noreferrer noopener"[^>]*>Plan #30<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?<\/span>/,
  );
  assert.match(
    answerHtml,
    /<p class="review-answer-q"[^>]*>Approve <a class="inline-ext-link" href="https:\/\/docs\.example\.com\/rfc\/31" target="_blank" rel="noreferrer noopener"[^>]*>RFC #31<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?\?<\/p>/,
  );
  assert.match(answerHtml, /aria-label="Chosen: Merge PR #32"/);
  assert.match(
    answerHtml,
    /<span class="review-answer-option-label">Merge <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/32" target="_blank" rel="noreferrer noopener"[^>]*>PR #32<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?<\/span>/,
  );
  assert.match(
    answerHtml,
    /<span class="decision-option-detail">Checks in <a class="inline-ext-link" href="https:\/\/ci\.example\.com\/33" target="_blank" rel="noreferrer noopener"[^>]*>CI #33<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)? passed<\/span>/,
  );

  const askedHtml = render(createElement(AskedQuestionCard, { review }));
  assert.match(askedHtml, /href="https:\/\/docs\.example\.com\/plan\/30" target="_blank" rel="noreferrer noopener"[^>]*>Plan #30<\/a>/);
  assert.match(askedHtml, /href="https:\/\/ci\.example\.com\/33" target="_blank" rel="noreferrer noopener"[^>]*>CI run<\/a>/);

  // Closed question card renders clean plain aria-label and clickable linked title.
  const closedReview: ReviewItem = {
    ...review,
    status: "dismissed",
    title: "Close [PR #34](https://github.com/org/repo/pull/34?a=1&amp;b=2)?",
    body: "Close [PR #34](https://github.com/org/repo/pull/34?a=1&amp;b=2)?",
  };
  const closedHtml = render(createElement(ClosedQuestionCard, { review: closedReview }));
  assert.match(closedHtml, /aria-label="Closed: Close PR #34\?"/);
  assert.match(
    closedHtml,
    /<span class="review-answer-title">Close <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/34\?a=1&amp;b=2" target="_blank" rel="noreferrer noopener"[^>]*>PR #34<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?\?<\/span>/,
  );

  // Snoozed inbox row and snoozed conversation card render clean aria-label and clickable linked title.
  const snoozedReview: ReviewItem = {
    ...review,
    status: "snoozed",
    title: "Revisit [Issue #35](https://github.com/org/repo/issues/35)?",
    body: "Revisit [Issue #35](https://github.com/org/repo/issues/35)?",
    snooze: {
      at: 1000,
      until: 5000,
      mode: "hold",
      optionId: null,
      remindedAt: null,
      instructed: true,
    },
  };
  const session = {
    id: "s-1",
    name: "Finch",
    agent: "claude",
    cwd: "/repo",
    state: "idle",
    task: null,
  } as unknown as Session;
  const snoozedInboxHtml = render(createElement(SnoozedInboxRow, { review: snoozedReview, session, onOpenSession: () => {} }));
  assert.match(snoozedInboxHtml, /aria-label="Snoozed: Revisit Issue #35\?"/);
  assert.match(
    snoozedInboxHtml,
    /<p class="inbox-line inbox-snoozed-question">Revisit <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/issues\/35" target="_blank" rel="noreferrer noopener"[^>]*>Issue #35<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?\?<\/p>/,
  );

  const snoozedCardHtml = render(createElement(SnoozedReviewCard, { review: snoozedReview }));
  assert.match(snoozedCardHtml, /aria-label="Snoozed: Revisit Issue #35\?"/);
  assert.match(
    snoozedCardHtml,
    /<span class="review-answer-title">Revisit <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/issues\/35" target="_blank" rel="noreferrer noopener"[^>]*>Issue #35<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?\?<\/span>/,
  );

  // Snoozed item built through production `requestInputReview` (which strips Markdown from stored `title`)
  // renders the original Markdown from `review.question` in SnoozedInboxRow and SnoozedReviewCard.
  const filedAsk = requestInputReview({
    question: "Merge [PR #42](https://github.com/org/repo/pull/42) now?",
    context: "All checks passed.",
  });
  assert.equal(filedAsk.title, "Merge PR #42 now?");
  const snoozedFiledReview: ReviewItem = {
    id: "rev-snoozed-filed",
    sessionId: "s-1",
    kind: filedAsk.kind,
    title: filedAsk.title,
    question: filedAsk.question,
    body: filedAsk.body,
    decisions: filedAsk.decisions,
    status: "snoozed",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    snooze: {
      at: 1000,
      until: 5000,
      mode: "hold",
      optionId: null,
      remindedAt: null,
      instructed: true,
    },
  };
  const snoozedFiledInboxHtml = render(createElement(SnoozedInboxRow, { review: snoozedFiledReview, session, onOpenSession: () => {} }));
  assert.match(snoozedFiledInboxHtml, /aria-label="Snoozed: Merge PR #42 now\?"/);
  assert.match(
    snoozedFiledInboxHtml,
    /<p class="inbox-line inbox-snoozed-question">Merge <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)? now\?<\/p>/,
  );
  assert.doesNotMatch(snoozedFiledInboxHtml, /All checks passed/);

  const snoozedFiledCardHtml = render(createElement(SnoozedReviewCard, { review: snoozedFiledReview }));
  assert.match(snoozedFiledCardHtml, /aria-label="Snoozed: Merge PR #42 now\?"/);
  assert.match(
    snoozedFiledCardHtml,
    /<span class="review-answer-title">Merge <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)? now\?<\/span>/,
  );

  // Mixed bare URL + descriptive Markdown link filed through `requestInputReview`:
  // both destinations remain clickable in both snoozed views (the bare URL in `title` must not mask the Markdown link).
  const mixedAsk = requestInputReview({
    question: "Compare https://docs.example.com/guide with [PR #42](https://github.com/example/repo/pull/42)?",
    context: "Extra context stays out of the snoozed line.",
  });
  assert.equal(mixedAsk.title, "Compare https://docs.example.com/guide with PR #42?");
  const snoozedMixedReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-snoozed-mixed",
    title: mixedAsk.title,
    question: mixedAsk.question,
    body: mixedAsk.body,
    decisions: mixedAsk.decisions,
  };
  const snoozedMixedInboxHtml = render(createElement(SnoozedInboxRow, { review: snoozedMixedReview, session, onOpenSession: () => {} }));
  assert.match(
    snoozedMixedInboxHtml,
    /href="https:\/\/docs\.example\.com\/guide" target="_blank" rel="noreferrer noopener"[^>]*>https:\/\/docs\.example\.com\/guide<\/a>/,
  );
  assert.match(
    snoozedMixedInboxHtml,
    /href="https:\/\/github\.com\/example\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>/,
  );
  assert.doesNotMatch(snoozedMixedInboxHtml, /Extra context/);

  const snoozedMixedCardHtml = render(createElement(SnoozedReviewCard, { review: snoozedMixedReview }));
  assert.match(
    snoozedMixedCardHtml,
    /href="https:\/\/docs\.example\.com\/guide" target="_blank" rel="noreferrer noopener"[^>]*>https:\/\/docs\.example\.com\/guide<\/a>/,
  );
  assert.match(
    snoozedMixedCardHtml,
    /href="https:\/\/github\.com\/example\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>/,
  );

  // Multi-paragraph open-ended question filed through `requestInputReview`:
  // a link in a later paragraph of the question stays clickable in both snoozed views while separate context stays out.
  const multiParaAsk = requestInputReview({
    question: "Ready to release?\n\nHave we reviewed [PR #42](https://github.com/example/repo/pull/42)?",
    context: "Separate context stays out of the snoozed line.",
  });
  assert.equal(multiParaAsk.title, "Ready to release? Have we reviewed PR #42?");
  assert.equal(multiParaAsk.question, "Ready to release?\n\nHave we reviewed [PR #42](https://github.com/example/repo/pull/42)?");
  const snoozedMultiParaReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-snoozed-multipara",
    title: multiParaAsk.title,
    question: multiParaAsk.question,
    body: multiParaAsk.body,
    decisions: multiParaAsk.decisions,
  };
  for (const html of [
    render(createElement(SnoozedInboxRow, { review: snoozedMultiParaReview, session, onOpenSession: () => {} })),
    render(createElement(SnoozedReviewCard, { review: snoozedMultiParaReview })),
  ]) {
    assert.match(
      html,
      /href="https:\/\/github\.com\/example\/repo\/pull\/42" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>/,
    );
    assert.doesNotMatch(html, /Separate context/);
  }

  // Legacy pre-v157 open-ended review whose raw Markdown was clipped into `title` by old `titleLine(question)`
  // with no additional paragraphs remaining in `body`:
  // unambiguously recovers the complete descriptive link in both snoozed views.
  const legacyRawQuestion =
    "Should we merge [PR #42](https://github.com/example/organization/repository/pull/429999999999)?";
  const legacyRawClippedTitle = titleLine(legacyRawQuestion);
  assert.ok(legacyRawClippedTitle.endsWith("…"), "legacy raw title is clipped mid-URL");
  const legacyClippedReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-legacy-clipped",
    title: legacyRawClippedTitle,
    question: undefined,
    body: legacyRawQuestion,
    decisions: null,
  };
  for (const html of [
    render(createElement(SnoozedInboxRow, { review: legacyClippedReview, session, onOpenSession: () => {} })),
    render(createElement(SnoozedReviewCard, { review: legacyClippedReview })),
  ]) {
    assert.match(
      html,
      /href="https:\/\/github\.com\/example\/organization\/repository\/pull\/429999999999" target="_blank" rel="noreferrer noopener"[^>]*>PR #42<\/a>/,
    );
  }

  // Legacy pre-v157 open-ended review with enough first-paragraph prose to clip `title`, a
  // descriptive Markdown link in the second paragraph, and separate context in the third:
  // clipped-prefix equality with more paragraphs remaining is ambiguous, so both snoozed views
  // show the inert clipped preview (`…`) instead of pretending paragraph 1 is the whole question,
  // keep separately submitted context hidden, and keep Answer now available to open the full question.
  const legacyClippedPara1 =
    "This first paragraph has more than enough plain prose to clip the legacy title cleanly.";
  const legacyClippedPara1Title = titleLine(legacyClippedPara1);
  assert.ok(legacyClippedPara1Title.endsWith("…"), "first paragraph clips legacy title");
  const legacyLaterLinkReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-legacy-later-link",
    title: legacyClippedPara1Title,
    question: undefined,
    body:
      `${legacyClippedPara1}\n\n` +
      "Have we reviewed [PR #42](https://github.com/example/repo/pull/42)?\n\n" +
      "DISTINCT_LEGACY_CONTEXT_MARKER",
    decisions: null,
  };
  for (const html of [
    render(createElement(SnoozedInboxRow, { review: legacyLaterLinkReview, session, onOpenSession: () => {} })),
    render(createElement(SnoozedReviewCard, { review: legacyLaterLinkReview })),
  ]) {
    assert.ok(html.includes(legacyClippedPara1Title), "shows clipped ellipsis preview");
    assert.doesNotMatch(html, /clip the legacy title cleanly\./, "does not render truncated paragraph 1 as complete");
    assert.doesNotMatch(html, /<a\b/);
    assert.doesNotMatch(html, /DISTINCT_LEGACY_CONTEXT_MARKER/);
    assert.match(html, />Answer now<\/button>/);
  }

  // Legacy pre-v157 open-ended review with a short first paragraph, a second-paragraph Markdown
  // link whose URL crosses the title clipping boundary, and separate context in the third:
  // clipped-prefix equality with more paragraphs remaining stays inert (no truncated `…` href),
  // keeps separate context hidden, and preserves Answer now.
  const legacyMultiParaLinkQuestion =
    "Short para 1\n\n" +
    "Review [PR #42](https://github.com/example/organization/repository/pull/429999999999)?";
  const legacyMultiParaLinkTitle = titleLine(legacyMultiParaLinkQuestion);
  assert.ok(legacyMultiParaLinkTitle.endsWith("…"), "legacy multiparagraph link title is clipped mid-URL");
  const legacyMultiParaLinkReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-legacy-multipara-link",
    title: legacyMultiParaLinkTitle,
    question: undefined,
    body: `${legacyMultiParaLinkQuestion}\n\nDISTINCT_LEGACY_CONTEXT_MARKER`,
    decisions: null,
  };
  for (const html of [
    render(createElement(SnoozedInboxRow, { review: legacyMultiParaLinkReview, session, onOpenSession: () => {} })),
    render(createElement(SnoozedReviewCard, { review: legacyMultiParaLinkReview })),
  ]) {
    assert.doesNotMatch(html, /<a\b/);
    assert.doesNotMatch(html, /DISTINCT_LEGACY_CONTEXT_MARKER/);
    assert.match(html, />Answer now<\/button>/);
  }

  // Unrecoverable clipped legacy preview (clipped mid-URL title matching no leading body prefix):
  // both snoozed views render the clipped title as inert plain text (never linking the truncated
  // URL), keep separately submitted context hidden, and keep Answer now available.
  const unrecoverableClippedReview: ReviewItem = {
    ...snoozedFiledReview,
    id: "rev-legacy-unrecoverable-clipped",
    title: "Ready? Check [PR #42](https://github.com/example/org/repo/p…",
    question: undefined,
    body: "Different intro paragraph\n\nCheck [PR #42](https://github.com/example/org/repo/pull/429999999999)?\n\nDISTINCT_LEGACY_CONTEXT_MARKER",
    decisions: null,
  };
  for (const html of [
    render(createElement(SnoozedInboxRow, { review: unrecoverableClippedReview, session, onOpenSession: () => {} })),
    render(createElement(SnoozedReviewCard, { review: unrecoverableClippedReview })),
  ]) {
    assert.doesNotMatch(html, /<a\b/);
    assert.match(html, /Ready\? Check \[PR #42\]\(https:\/\/github\.com\/example\/org\/repo\/p…/);
    assert.doesNotMatch(html, /DISTINCT_LEGACY_CONTEXT_MARKER/);
    assert.match(html, />Answer now<\/button>/);
  }
});

test("generated plain question preview titles never turn a URL inside a link label into a separate destination", () => {
  const ask = requestInputReview({
    question: "Use [Replacement for https://docs.example.com/old](https://docs.example.com/new)?",
  });
  assert.equal(ask.title, "Use Replacement for https://docs.example.com/old?");
  const pendingReview: ReviewItem = {
    id: "rev-label-url",
    sessionId: "s-1",
    kind: ask.kind,
    title: ask.title,
    question: ask.question,
    body: ask.body,
    decisions: ask.decisions,
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
  };
  const pendingHtml = render(createElement(ReviewCard, { review: pendingReview }));
  assert.match(pendingHtml, /<h3[^>]*>Use Replacement for https:\/\/docs\.example\.com\/old\?<\/h3>/);
  assert.match(
    pendingHtml,
    /href="https:\/\/docs\.example\.com\/new" target="_blank" rel="noreferrer noopener"[^>]*>Replacement for https:\/\/docs\.example\.com\/old<\/a>/,
  );
  assert.doesNotMatch(pendingHtml, /href="https:\/\/docs\.example\.com\/old"/);

  const session = {
    id: "s-1",
    name: "Finch",
    agent: "claude",
    cwd: "/repo",
    state: "idle",
    task: null,
  } as unknown as Session;
  const snoozedHtml = render(createElement(SnoozedInboxRow, {
    review: {
      ...pendingReview,
      status: "snoozed",
      snooze: { at: 1000, until: 5000, mode: "hold", optionId: null, remindedAt: null, instructed: true },
    },
    session,
    onOpenSession: () => {},
  }));
  assert.match(
    snoozedHtml,
    /href="https:\/\/docs\.example\.com\/new" target="_blank" rel="noreferrer noopener"[^>]*>Replacement for https:\/\/docs\.example\.com\/old<\/a>/,
  );
  assert.doesNotMatch(snoozedHtml, /href="https:\/\/docs\.example\.com\/old"/);

  const answeredHtml = render(createElement(ReviewAnswerCard, {
    review: { ...pendingReview, status: "answered", response: "Yes", resolvedAt: 2000 },
  }));
  assert.match(
    answeredHtml,
    /href="https:\/\/docs\.example\.com\/new" target="_blank" rel="noreferrer noopener"[^>]*>Replacement for https:\/\/docs\.example\.com\/old<\/a>/,
  );
  assert.doesNotMatch(answeredHtml, /href="https:\/\/docs\.example\.com\/old"/);
});

test("IntentProposalCard renders clickable links in its heading", () => {
  const intentReview: ReviewItem = {
    id: "rev-intent-1",
    sessionId: "s-1",
    kind: "input",
    title: "Update intent for [Issue #60](https://github.com/org/repo/issues/60)",
    body: "Propose narrowing scope to Issue #60.",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    intentProposal: {
      source: "session",
      taskId: "t-1",
      objectiveVersion: 1,
      currentIntent: "Original intent.",
      instruction: "Focus on Issue #60.",
      proposed: "Updated intent for Issue #60.",
      alternatives: [],
      canStopAsking: false,
      outcome: null,
      gaps: null,
      mismatchTrigger: null,
    },
  };
  const html = render(createElement(ReviewCard, { review: intentReview }));
  assert.match(html, /class="review review-input review-intent"/);
  assert.match(
    html,
    /<h3[^>]*>Update intent for <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/issues\/60" target="_blank" rel="noreferrer noopener"[^>]*>Issue #60<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?<\/h3>/,
  );
});

test("ReviewCard renders clickable links in an ordinary pending plan heading", () => {
  const planReview: ReviewItem = {
    id: "rev-plan-1",
    sessionId: "s-1",
    kind: "plan",
    title: "Rollout plan for [PR #61](https://github.com/org/repo/pull/61)",
    body: "Plain plan body with no links.",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
  };
  const html = render(createElement(ReviewCard, { review: planReview }));
  assert.match(html, /class="review review-plan"/);
  assert.match(
    html,
    /<h3[^>]*>Rollout plan for <a class="inline-ext-link" href="https:\/\/github\.com\/org\/repo\/pull\/61" target="_blank" rel="noreferrer noopener"[^>]*>PR #61<\/a>(?:<span[^>]*class="tt-desc">[^<]*<\/span>)?<\/h3>/,
  );
});
