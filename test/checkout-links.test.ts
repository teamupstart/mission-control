import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { checkoutFragmentPath, checkoutLinkTarget } from "../src/web/lib/workspaceLinks.ts";
import { checkoutLinksAsFragments, validateStaticReportHtml } from "../src/server/archives/html.ts";
import { useCheckoutLinks, type OpenCheckoutPath } from "../src/web/lib/checkoutLinks.ts";
import type { WorkspaceLinkHandler } from "../src/web/components/Markdown.tsx";
import { PlanView } from "../src/web/components/PlanView.tsx";
import { questionLinkPath } from "../src/web/components/QuestionBody.tsx";

const MOCKUP = "docs/mockups/editable-intent/intent-view.html";
const PATHS = new Set([MOCKUP, "docs/plan.md", "README.md", "notes#1.md"]);

test("every spelling an agent writes for a mock-up resolves to the one listed file", () => {
  const at = (href: string) => checkoutLinkTarget(href, PATHS);
  assert.deepEqual(at(MOCKUP), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(at(`./${MOCKUP}`), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(at(`${MOCKUP}#placement`), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(at(`./${MOCKUP}?v=2#placement`), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(at("docs/plan.md:12"), { path: "docs/plan.md", line: 12, column: null });
  assert.deepEqual(at("docs/plan.md:12:4"), { path: "docs/plan.md", line: 12, column: 4 });
  assert.deepEqual(at("docs/plan.md#L7"), { path: "docs/plan.md", line: 7, column: null });
  assert.deepEqual(at("docs/mockups/editable-intent/intent%2Dview.html"), { path: MOCKUP, line: null, column: null });
  // A listed name that really contains `#` beats reading it as a fragment.
  assert.deepEqual(at("notes#1.md"), { path: "notes#1.md", line: null, column: null });
});

test("links that are not checkout files are never claimed", () => {
  for (const href of [
    "",
    "#the-mock-ups",
    "?tab=files",
    `https://example.com/${MOCKUP}`,
    `//example.com/${MOCKUP}`,
    `mailto:someone@example.com`,
    `file:///${MOCKUP}`,
    "docs/mockups/editable-intent/missing.html",
    `${MOCKUP}.bak`,
    `see ${MOCKUP}`,
    "docs/%E0%A4%A.html",
  ]) {
    assert.equal(checkoutLinkTarget(href, PATHS), null, href);
  }
  assert.equal(checkoutLinkTarget(MOCKUP, new Set()), null);
});

test("a managed plan's #checkout: fragment names a checkout file, and nothing outside it", () => {
  assert.deepEqual(checkoutFragmentPath(`#checkout:${MOCKUP}`), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(checkoutFragmentPath(`#checkout:./${MOCKUP}`), { path: MOCKUP, line: null, column: null });
  assert.deepEqual(checkoutFragmentPath("#checkout:docs/plan.md:12"), { path: "docs/plan.md", line: 12, column: null });
  assert.deepEqual(checkoutFragmentPath("#checkout:README.md:3"), { path: "README.md", line: 3, column: null });
  assert.deepEqual(checkoutFragmentPath("#checkout:docs%2Fplan.md"), { path: "docs/plan.md", line: null, column: null });
  for (const href of [
    "#checkout:", "#checkout:../outside.html", "#checkout:/etc/passwd", "#checkout:https://example.com/x",
    "#checkout:javascript:alert(1)", "#checkouts:docs/plan.md", MOCKUP, "#plan",
  ]) {
    assert.equal(checkoutFragmentPath(href), null, href);
  }
  // Claimed only when the listing holds the file.
  assert.deepEqual(checkoutLinkTarget(`#checkout:${MOCKUP}`, PATHS), { path: MOCKUP, line: null, column: null });
  assert.equal(checkoutLinkTarget("#checkout:docs/mockups/missing.html", PATHS), null);
});

test("plan save and archive validation accept the #checkout: form and still refuse a bare relative link", () => {
  const bundle = new Set(["plan.md", "plan.html"]);
  // The same call `save_plan` makes for a plan's HTML, and the one an archive makes on read.
  assert.equal(validateStaticReportHtml(`<a href="#checkout:${MOCKUP}">Mock-up</a>`, bundle, true).ok, true);
  assert.equal(validateStaticReportHtml(`<a href="#checkout:${MOCKUP}">Mock-up</a>`, bundle).ok, true);
  assert.equal(validateStaticReportHtml(`<a href="${MOCKUP}">Mock-up</a>`, bundle, true).ok, false);
});

test("plan save stores a plain checkout link as a #checkout: fragment, and leaves everything else", () => {
  const bundle = new Set(["plan.md", "plan.html", "phases.md", "phases.html"]);
  const page = [
    `<a href="${MOCKUP}">A</a>`,
    `<a class="m" href='./${MOCKUP}?v=2#top'>B</a>`,
    `<a href="docs/My%20Plan.md">C</a>`,
    `<a href="phases.html">Bundle</a>`,
    `<a href="phases.htm">Typo</a>`,
    `<a href="../outside/x.html">Out</a>`,
    `<a href="https://example.com/${MOCKUP}">Web</a>`,
    `<a href="#section">Anchor</a>`,
  ].join("");
  const { html, rewritten } = checkoutLinksAsFragments(page, bundle);
  assert.deepEqual(rewritten, ["docs/My Plan.md", MOCKUP]);
  assert.equal(html, [
    `<a href="#checkout:${MOCKUP}">A</a>`,
    `<a class="m" href="#checkout:${MOCKUP}">B</a>`,
    `<a href="#checkout:docs/My%20Plan.md">C</a>`,
    `<a href="phases.html">Bundle</a>`,
    `<a href="phases.htm">Typo</a>`,
    `<a href="../outside/x.html">Out</a>`,
    `<a href="https://example.com/${MOCKUP}">Web</a>`,
    `<a href="#section">Anchor</a>`,
  ].join(""));
  // The rewritten checkout links pass the save check; the bundle typo and the escape still fail it.
  const problems = validateStaticReportHtml(html, bundle, true);
  assert.equal(problems.ok, false);
  const messages = problems.ok ? "" : problems.problems.map((problem) => problem.message).join("\n");
  assert.match(messages, /phases\.htm/);
  assert.match(messages, /leaves the report directory/);
  assert.doesNotMatch(messages, /docs\/mockups/);
  // And the stored fragment names the same file the dashboard opens.
  assert.deepEqual(checkoutFragmentPath(`#checkout:${MOCKUP}`)?.path, MOCKUP);
  assert.deepEqual(checkoutFragmentPath("#checkout:docs/My%20Plan.md")?.path, "docs/My Plan.md");
  // A bare name is a checkout root file only when the checkout holds it: README.md is linked,
  // the bundle typo still is not, and without a checkout answer nothing bare is rewritten.
  const root = checkoutLinksAsFragments(
    `<a href="README.md">Readme</a><a href="./Makefile#L3">Make</a><a href="phases.htm">Typo</a>`,
    bundle,
    (name) => name === "README.md" || name === "Makefile",
  );
  assert.equal(root.html, `<a href="#checkout:README.md">Readme</a><a href="#checkout:Makefile">Make</a><a href="phases.htm">Typo</a>`);
  assert.deepEqual(root.rewritten, ["Makefile", "README.md"]);
  assert.deepEqual(checkoutLinkTarget("#checkout:README.md", new Set(["README.md"])), { path: "README.md", line: null, column: null });
  assert.equal(checkoutLinksAsFragments(`<a href="README.md">Readme</a>`, bundle).rewritten.length, 0);
  // Nothing to rewrite returns the page byte for byte, and an image is never a link.
  const still = `<img src="${MOCKUP}"><a href="plan.md">x</a>`;
  assert.deepEqual(checkoutLinksAsFragments(still, bundle), { html: still, rewritten: [] });
});

test("a question's context and a plan body share the claim rule", () => {
  assert.equal(questionLinkPath(`./${MOCKUP}#top`, PATHS), MOCKUP);
  assert.equal(questionLinkPath(`https://example.com/${MOCKUP}`, PATHS), null);
});

/** Render a component that only captures what `useCheckoutLinks` hands to `Markdown`. */
function linksFor(
  paths: ReadonlySet<string> | null,
  onOpenPath: OpenCheckoutPath | undefined,
): ReturnType<typeof useCheckoutLinks> {
  let captured!: ReturnType<typeof useCheckoutLinks>;
  function Probe(): null {
    captured = useCheckoutLinks(paths, onOpenPath);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return captured;
}

test("the link handler opens the listed file at its line and declines everything else", () => {
  const opened: [string, number | null | undefined][] = [];
  const { onLinkClick, filePaths } = linksFor(PATHS, (path, line) => opened.push([path, line]));
  assert.equal(filePaths, PATHS);
  const click = onLinkClick as WorkspaceLinkHandler;
  assert.equal(click(`./${MOCKUP}#placement`, true), true, "a probe claims the link");
  assert.deepEqual(opened, [], "a probe opens nothing");
  assert.equal(click(`./${MOCKUP}#placement`), true);
  assert.equal(click("docs/plan.md:12"), true);
  assert.equal(click("https://example.com/"), false);
  assert.equal(click("#the-mock-ups"), false);
  assert.deepEqual(opened, [[MOCKUP, null], ["docs/plan.md", 12]]);
});

test("without a listing or an opener the Markdown stays unlinked", () => {
  assert.deepEqual(linksFor(null, () => undefined), { onLinkClick: undefined, filePaths: null });
  assert.deepEqual(linksFor(PATHS, undefined), { onLinkClick: undefined, filePaths: null });
});

const PLAN = `## The mock-ups\n\n- [Intent view](${MOCKUP})\n- [Design notes](https://example.com/notes)\n\nSee \`docs/plan.md\` for the rest.`;

test("a plan body with a session links its mock-ups and bare checkout paths to Files", () => {
  const html = renderToStaticMarkup(createElement(PlanView, { markdown: PLAN, paths: PATHS, onOpenPath: () => undefined }));
  assert.match(html, new RegExp(`<a href="${MOCKUP}"[^>]*>Intent view</a>`));
  // The bare path in backticks is marked up as a workspace link, as it is in a question.
  assert.match(html, /<a class="workspace-path" href="docs\/plan\.md"/);
  // A web link is never claimed and still leaves in a new tab, as it does with no session.
  assert.match(html, /<a href="https:\/\/example\.com\/notes" target="_blank" rel="noreferrer noopener"[^>]*>Design notes<\/a>/);
});

test("a plan body with no session renders as it always did", () => {
  const html = renderToStaticMarkup(createElement(PlanView, { markdown: PLAN }));
  assert.doesNotMatch(html, /workspace-path/);
  assert.match(html, /<a href="https:\/\/example\.com\/notes" target="_blank" rel="noreferrer noopener"[^>]*>Design notes<\/a>/);
});
