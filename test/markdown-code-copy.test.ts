import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CODE_BLOCK_COPY_FLAG_ID, FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { Markdown, markdownPropsEqual } from "../src/web/components/Markdown.tsx";
import { PlanView } from "../src/web/components/PlanView.tsx";

type MarkdownProps = Parameters<typeof Markdown>[0];
const props = (value: Record<string, unknown>): MarkdownProps => value as unknown as MarkdownProps;
const ON: FeatureFlagsConfig = { enableAll: false, overrides: { [CODE_BLOCK_COPY_FLAG_ID]: true } };

function render(element: ReactElement, config: FeatureFlagsConfig = ON): string {
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: config }, element));
}

const DOC = "Run this:\n\n```bash\nnpm test\n```\n\nand `inline` code stays inline.\n\n```\nplain fence\n```";
const BUTTON = /<button type="button" class="md-code-copy" aria-label="Copy"/g;

test("the code block copy flag ships on by default", () => {
  const flag = FEATURE_FLAGS.find((candidate) => candidate.id === CODE_BLOCK_COPY_FLAG_ID);
  assert.equal(flag?.stage, "default-on");
  assert.equal(FEATURE_FLAGS_DEFAULTS.enableAll, false);
  const html = render(createElement(Markdown, props({ copyButton: true }), DOC), FEATURE_FLAGS_DEFAULTS);
  assert.equal(html.match(BUTTON)?.length, 2, "drawn on an untouched install without Enable all");
});

test("opted in with the flag on, every fenced block carries a Copy button and inline code does not", () => {
  const html = render(createElement(Markdown, props({ copyButton: true }), DOC));
  assert.equal(html.match(BUTTON)?.length, 2, "one button per fence, whatever its language");
  assert.match(html, /<div class="md-code-block"><pre><code class="hljs language-bash">/);
  assert.match(html, /<code>inline<\/code>/);
  assert.doesNotMatch(html, /<code>inline<\/code><div/);
});

test("without the opt-in the markup is exactly what it was", () => {
  const html = render(createElement(Markdown, null, DOC));
  assert.doesNotMatch(html, /md-code-/);
  assert.match(html, /<pre><code class="hljs language-bash">/);
});

test("opted in but with the flag off, no button is drawn", () => {
  const html = render(createElement(Markdown, props({ copyButton: true }), DOC), {
    enableAll: false,
    overrides: { [CODE_BLOCK_COPY_FLAG_ID]: false },
  });
  assert.doesNotMatch(html, /md-code-/);
});

test("the opt-in composes with block anchors and diagram renderers", () => {
  const anchored = render(createElement(Markdown, props({ copyButton: true, blockAnchor: () => undefined }), "```sh\nls\n```"));
  assert.match(anchored, /class="md-block-anchor"[^>]*><div class="md-code-block"><pre>/);
  assert.equal(anchored.match(BUTTON)?.length, 1);

  const diagrams = render(createElement(Markdown, { copyButton: true, diagramRenderers: {} } as MarkdownProps, "```sh\nls\n```"));
  assert.equal(diagrams.match(BUTTON)?.length, 1);
});

test("plans and reports opt in through PlanView", () => {
  assert.equal(render(createElement(PlanView, { markdown: "```\nx\n```" })).match(BUTTON)?.length, 1);
});

test("the memo comparator sees the opt-in change", () => {
  assert.equal(markdownPropsEqual({ children: "a", copyButton: true }, { children: "a", copyButton: true }), true);
  assert.equal(markdownPropsEqual({ children: "a", copyButton: true }, { children: "a" }), false);
});
