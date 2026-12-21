import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { repoSetupCopy, repoSetupReceipt, type RepoSetupReason } from "../src/shared/repo-setup.ts";
import { RepoSetupChoices, RepoSetupReceiptBlock } from "../src/web/components/RepoSetupNote.tsx";

function escaped(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const CASES: Array<{ name: string; reasons: RepoSetupReason[] }> = [
  { name: "one reason", reasons: ["no-agents-md"] },
  { name: "two reasons", reasons: ["no-agents-md", "no-memory-index"] },
  { name: "three reasons", reasons: ["no-agents-md", "no-repo-facts", "no-memory-index"] },
];

for (const { name, reasons } of CASES) {
  test(`the note's row for ${name} draws the shared words unchanged`, () => {
    const copy = repoSetupCopy({ repoName: "orders-api", reasons });
    const html = renderToStaticMarkup(h(RepoSetupChoices, { repoName: "orders-api", reasons, busy: false, onChoose: () => {} }));
    assert.ok(html.includes(escaped(copy.line)), html);
    assert.match(html, /aria-label="Agent setup for orders-api"/);
    // Start is the primary, and every label is the shared copy's.
    assert.match(html, new RegExp(`btn btn-primary"[^>]*>${copy.start}<`));
    assert.ok(html.includes(`>${copy.later}<`));
    assert.ok(html.includes(`>${copy.never}<`));
    assert.ok(!html.includes("disabled"));
  });
}

test("a row with a request in flight disables all three choices", () => {
  const html = renderToStaticMarkup(h(RepoSetupChoices, { repoName: "orders-api", reasons: ["no-agents-md"], busy: true, onChoose: () => {} }));
  assert.equal(html.match(/disabled=""/g)?.length, 3);
});

test("the row never uses the machine-setup phrases", () => {
  const html = renderToStaticMarkup(h(RepoSetupChoices, { repoName: "orders-api", reasons: ["no-agents-md", "no-memory-index"], busy: false, onChoose: () => {} }));
  for (const phrase of ["Open Setup", "Fix in Setup"]) assert.ok(!html.includes(phrase), phrase);
});

test("a receipt with a task link keeps its Open link and offers no Dismiss", () => {
  const text = repoSetupReceipt({ kind: "filed", repoName: "orders-api", task: { id: "t1", title: "Set up orders-api for agents" } });
  const html = renderToStaticMarkup(h(RepoSetupReceiptBlock, { receipt: { text, link: { kind: "task", id: "t1", title: "Set up orders-api for agents" } }, onDismiss: () => {} }));
  assert.ok(html.includes(escaped(text)));
  assert.match(html, /<a [^>]*href="#\/fleet\?task=t1"[^>]*>Open<\/a>/);
  assert.ok(!html.includes("Dismiss"));
});

test("a receipt with a pull request link opens it in a new tab and offers no Dismiss", () => {
  const url = "https://github.com/acme/orders-api/pull/7";
  const text = repoSetupReceipt({ kind: "open-pr", repoName: "orders-api", url });
  const html = renderToStaticMarkup(h(RepoSetupReceiptBlock, { receipt: { text, link: { kind: "pull-request", url } }, onDismiss: () => {} }));
  assert.match(html, /href="https:\/\/github.com\/acme\/orders-api\/pull\/7"[^>]*rel="noopener noreferrer"/);
  assert.ok(!html.includes("Dismiss"));
});

test("a linkless receipt draws a Dismiss button", () => {
  const text = repoSetupReceipt({ kind: "set-up", repoName: "orders-api" });
  const html = renderToStaticMarkup(h(RepoSetupReceiptBlock, { receipt: { text, link: null }, onDismiss: () => {} }));
  assert.ok(html.includes(escaped(text)));
  assert.match(html, />Dismiss<\/button>/);
  assert.ok(!html.includes("<a "));
});
