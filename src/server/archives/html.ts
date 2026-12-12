import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { ARCHIVE_TEXT_LIMITS } from "@shared/archives.ts";
import { checkoutFragmentHref } from "@shared/checkout-links.ts";

/**
 * Static-HTML validation and visible-text extraction for an archived report page.
 *
 * Parsed with `parse5`, a standards-compliant HTML5 parser that builds a tree and does
 * NOTHING else: it runs no script, fetches no resource, has no DOM, no layout, and no
 * network. That is the whole reason it is here rather than Electron, a headless browser, or
 * a regex. A regex over HTML would be a security boundary built on a lie - the parser is the
 * only thing that agrees with what a browser will actually see - and a browser would
 * execute the very page this is trying to prove inert.
 *
 * Two jobs, deliberately in one module because they must agree about the tree:
 *
 * - `validateStaticReportHtml` decides whether a report may be archived and indexed at all.
 *   Version 1 allows static markup, inline CSS, inline SVG, fragment links, bounded `data:`
 *   images, relative links that stay inside the report directory, and an `http(s)` target on
 *   an `<a href>`. Everything that can execute, or that fetches on its own, is refused.
 * - `extractVisibleText` produces the bounded text that makes a report searchable, after
 *   removing non-content and hidden nodes. It never follows a link.
 *
 * Both are applied to Mission Control's own captures AND to bundles somebody copied in.
 * A foreign report is untrusted input that a human will be shown; there is no "we wrote it"
 * fast path.
 */

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** Elements that can execute, navigate, or embed another browsing context. */
const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "embed",
  "object",
  "applet",
  "portal",
  "form",
  // `<base>` silently re-roots every relative URL in the document, which would make the
  // containment proof below meaningless - the same href could resolve anywhere.
  "base",
  // SMIL. `<set attributeName="href" to="javascript:…">` rewrites an attribute after the
  // document has been checked, which is precisely the "content that only appears after
  // runtime execution" version 1 refuses - the checked tree stops describing the live one.
  // A static report has no use for animation, so this is a ban rather than an analysis.
  "set",
  "animate",
  "animatemotion",
  "animatetransform",
  "discard",
]);

/**
 * Attributes whose value is a URL, in any element. `xlink:href` arrives prefixed.
 *
 * `imagesrcset` is here for the reason it is easy to miss: a `<link rel=preload as=image>`
 * can carry ONLY that attribute and no `src` or `href`, so an element with no
 * recognised URL attribute still made a network request. A real headless browser fetched
 * exactly that shape past an earlier version of this list.
 */
const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "srcset",
  "imagesrcset",
  "action",
  "formaction",
  "data",
  "poster",
  "background",
  "cite",
  "longdesc",
  "manifest",
  "ping",
  "xlink:href",
]);

/**
 * Anything that only exists to run code, build content at runtime, or move the ground every
 * other check in this file stands on.
 *
 * `xml:base` is the second kind, and it is here for exactly the reason `<base>` is a
 * forbidden ELEMENT: it re-roots relative URL resolution for its subtree, so the containment
 * proof below stops describing what a browser will actually fetch. `urlProblem` reads the
 * literal attribute string and answers "this is a contained relative reference"; with
 * `<svg xml:base="https://evil.example/"><image xlink:href="chart.png"/></svg>` that answer
 * is true about the string and false about the request. Browsers still implement XML Base for
 * inline SVG, and the archived report is opened from `file://` with nothing re-checking it,
 * so a validator that let this through would be making a promise it cannot keep.
 *
 * Only `xml:base`, not the whole `xml:` prefix: `xml:space="preserve"` is ordinary in inline
 * SVG text and `xml:lang` is an accessibility affordance. Neither changes what a reference
 * resolves against, and refusing them would reject honest reports for nothing.
 */
const FORBIDDEN_ATTRIBUTES = new Set(["srcdoc", "xml:base"]);

/** Not content: their text is code, styling, or a fallback for a runtime this never has. */
const NON_CONTENT_ELEMENTS = new Set(["script", "style", "noscript", "template", "iframe"]);

/** SVG bookkeeping - real text inside an inline diagram (`text`, `title`, `desc`) is kept. */
const SVG_METADATA_ELEMENTS = new Set(["metadata", "defs", "symbol", "clippath", "mask"]);

/** The HTML standard's ASCII whitespace: what separates attributes. */
const HTML_WHITESPACE = new Set(["\t", "\n", "\f", "\r", " "]);

/** A scheme, per RFC 3986, is what turns a reference into somewhere else entirely. */
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
/** A checkout root file at a line (`README.md:12`), which `SCHEME_RE` alone would take for a URL. */
const ROOT_LOCATION_RE = /^[^/:?#]+:\d+(?::\d+)?(?:[?#]|$)/;

/** Bounded inline images: big enough for a chart, small enough not to be a payload. */
const MAX_DATA_URL_CHARS = 4 * 1024 * 1024;

/**
 * `scriptingEnabled: false`, which is the difference between validating a report and only
 * appearing to.
 *
 * With scripting ON - parse5's default, and a JS-enabled browser's behaviour - the contents
 * of `<noscript>` are RAW TEXT, so `<noscript><img src="https://evil/a.png"></noscript>`
 * arrives as a text node and the walk below sees no element and no URL attribute at all. A
 * browser with JavaScript disabled parses the same bytes as markup and issues the request.
 * Parsing with scripting off is what makes the tree this validates the WIDER of the two
 * readings, so anything either browser would act on is checked.
 */
const PARSER_OPTIONS = { scriptingEnabled: false } as const;

export interface ArchiveHtmlProblem {
  /** A short machine-readable reason, for tests and for a stable index diagnostic. */
  code: string;
  /** One sentence a human can act on. Never contains page content. */
  message: string;
}

export type ArchiveHtmlValidation =
  | { ok: true }
  | { ok: false; problems: ArchiveHtmlProblem[] };

/** How many distinct problems one refusal reports before it stops counting. */
const MAX_REPORTED_PROBLEMS = 20;

/**
 * Whether `html` is a self-contained, non-executing version 1 archive report.
 *
 * `relativeTargets` is the set of report-directory paths that a relative link is allowed to
 * name, relative to `report/report.html` itself - i.e. the report's companion files. A link
 * to a companion that is not in the bundle is refused rather than left dangling: the
 * archive is supposed to be readable with no checkout, and a link to a file that was never
 * captured is a promise the bundle cannot keep.
 *
 * Passing `null` skips only the membership half of the check; containment is still enforced,
 * because that is the part that stops a link escaping the bundle.
 */
export function validateStaticReportHtml(
  html: string,
  relativeTargets: ReadonlySet<string> | null = null,
  selfContained = false,
): ArchiveHtmlValidation {
  const problems: ArchiveHtmlProblem[] = [];
  const seen = new Set<string>();
  const add = (code: string, message: string): void => {
    const dedupe = `${code}:${message}`;
    if (seen.has(dedupe) || problems.length >= MAX_REPORTED_PROBLEMS) return;
    seen.add(dedupe);
    problems.push({ code, message });
  };

  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(html, PARSER_OPTIONS);
  } catch {
    return { ok: false, problems: [{ code: "unparseable", message: "the report is not HTML" }] };
  }

  walk(document, (node) => {
    if (!isElement(node)) return true;
    const tag = node.tagName.toLowerCase();
    if (FORBIDDEN_ELEMENTS.has(tag)) {
      add("forbidden_element", `<${tag}> is not allowed in an archived report`);
      return true;
    }
    for (const attr of node.attrs) {
      const name = attributeName(attr);
      if (name.startsWith("on")) {
        add("event_handler", `the ${name} event handler is not allowed in an archived report`);
        continue;
      }
      if (FORBIDDEN_ATTRIBUTES.has(name)) {
        add("forbidden_attribute", `the ${name} attribute is not allowed in an archived report`);
        continue;
      }
      if (name === "http-equiv" && attr.value.trim().toLowerCase() === "refresh") {
        add("meta_refresh", "a meta refresh is not allowed in an archived report");
        continue;
      }
      if (name === "style") {
        for (const problem of cssProblems(attr.value, relativeTargets, selfContained)) add(problem.code, problem.message);
        continue;
      }
      if (!URL_ATTRIBUTES.has(name)) continue;
      for (const value of splitUrlAttribute(name, attr.value)) {
        const problem = urlProblem(value, {
          linkTarget: LINK_TARGET_ATTRIBUTES.has(name),
          clickable: isClickableDestination(tag, name),
          relativeTargets,
          selfContained,
        });
        if (problem) add(problem.code, problem.message);
      }
    }
    if (tag === "style") {
      for (const problem of cssProblems(textOf(node), relativeTargets, selfContained)) add(problem.code, problem.message);
    }
    return true;
  });

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/**
 * The visible text of a report, normalized and bounded, for the search index.
 *
 * Bounded at `ARCHIVE_TEXT_LIMITS.reportText` because the index is a local convenience and a
 * 32 MiB report must not become 32 MiB of rows. Truncation is honest: the manifest summary
 * is indexed separately, so a list result stays useful even when a huge report's tail was
 * not indexed.
 */
export function extractVisibleText(html: string, cap: number = ARCHIVE_TEXT_LIMITS.reportText): string {
  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(html, PARSER_OPTIONS);
  } catch {
    return "";
  }
  const parts: string[] = [];
  let length = 0;
  walk(document, (node) => {
    if (isText(node)) {
      if (length >= cap) return false;
      const text = node.value;
      if (text.trim() === "") return true;
      parts.push(text);
      length += text.length;
      return true;
    }
    if (!isElement(node)) return true;
    const tag = node.tagName.toLowerCase();
    if (NON_CONTENT_ELEMENTS.has(tag) || SVG_METADATA_ELEMENTS.has(tag)) return false;
    if (isHidden(node)) return false;
    return true;
  });
  return normalizeWhitespace(parts.join(" ")).slice(0, cap);
}

/**
 * Every distinct path inside the report directory that a relative reference in `html` names,
 * from URL attributes, `style` attributes and `<style>` elements, resolved the way the checker
 * resolves them. A reference that climbs out of the directory, carries a scheme or is only a
 * fragment is not one of these: it is never a file that could travel with the page.
 *
 * What a report posted with a document collects beside it, so that Publish as scout can carry
 * the files its page links to (`reports.ts`).
 */
export function reportRelativeReferences(html: string): string[] {
  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(html, PARSER_OPTIONS);
  } catch {
    return [];
  }
  const found = new Set<string>();
  const collect = (values: readonly string[]): void => {
    for (const value of values) {
      const resolved = inReportReference(value);
      if (resolved) found.add(resolved);
    }
  };
  walk(document, (node) => {
    if (!isElement(node)) return true;
    for (const attr of node.attrs) collect(referenceValues(attributeName(attr), attr.value));
    if (node.tagName.toLowerCase() === "style") collect(cssReferences(textOf(node)));
    return true;
  });
  return [...found];
}

/**
 * `html` with every attribute removed whose relative reference names a file not in `targets`,
 * and the paths those attributes named, sorted.
 *
 * Publish as scout archives a report page with the files that were stored beside it. A link to
 * one that was not stored (a report posted before companions were stored, a file over the
 * limits, or one that was gone when the report was posted) would otherwise refuse the whole
 * page. Removing the attribute keeps the text a person reads: an `<a>` without `href` is plain
 * text, and the archive lists each path as missing.
 *
 * The rest of the document keeps its bytes: each attribute is cut out by its source location,
 * never by re-serializing the tree. In a `<style>` element, a reference to an unstored file is
 * rewritten token by token instead (a `url(...)` becomes `none`, an `@import` rule is removed
 * whole), and the rest of the stylesheet keeps its bytes.
 *
 * The unit is the attribute, never one value inside it. A `srcset` or `style` attribute that
 * names one unstored file and one stored file loses both references. That is deliberate: rewriting
 * a single candidate or `url()` would mean re-serializing srcset and CSS grammar, including
 * `data:` URLs whose commas defeat a naive split. The stored file is still in the bundle and
 * listed with its evidence, and an `<img>`'s own `src` is a separate attribute that is kept.
 */
export function unlinkMissingCompanions(
  html: string,
  targets: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string> = new Map(),
): { html: string; unlinked: string[] } {
  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(html, { ...PARSER_OPTIONS, sourceCodeLocationInfo: true });
  } catch {
    return { html, unlinked: [] };
  }
  // An attribute span is removed with the whitespace before it; a stylesheet span is replaced.
  const spans: Array<{ start: number; end: number; replacement?: string }> = [];
  const unlinked = new Set<string>();
  walk(document, (node) => {
    if (!isElement(node)) return true;
    const locations = node.sourceCodeLocation?.attrs;
    const tag = node.tagName.toLowerCase();
    if (tag === "style") {
      // A `<style>` element's reference to a file that was not stored is rewritten in place: a
      // `url(...)` becomes `none` and an `@import` rule is removed whole, so nothing is fetched.
      // Every other byte of the stylesheet stays.
      for (const child of childrenOf(node)) {
        if (!isText(child)) continue;
        const location = child.sourceCodeLocation;
        // Located by offset into the source, so only text the parser kept byte for byte (no
        // newline normalization) is rewritten; anything else is left for the checker to refuse.
        if (!location || html.slice(location.startOffset, location.endOffset) !== child.value) continue;
        for (const token of cssReferenceTokens(child.value)) {
          if (token.kind === "literal" || token.start < 0) continue;
          const path = inReportReference(token.value);
          if (!path || targets.has(path)) continue;
          // A missing `url(...)` becomes `none`. A missing `@import` loses its whole rule: an empty
          // target (`@import "";`) would resolve to the page's own URL and still be fetched.
          spans.push(token.kind === "import" && token.ruleStart !== undefined && token.ruleEnd !== undefined
            ? { start: location.startOffset + token.ruleStart, end: location.startOffset + token.ruleEnd, replacement: "" }
            : { start: location.startOffset + token.start, end: location.startOffset + token.end, replacement: "none" });
          unlinked.add(path);
        }
      }
    }
    for (const attr of node.attrs) {
      const name = attributeName(attr);
      const values = referenceValues(name, attr.value);
      // A single-URL attribute naming an alias (the page's own name in another spelling) is
      // rewritten to the name it has in the archive, keeping any query or fragment, so the link
      // still resolves. Only that attribute's text changes.
      if (aliases.size > 0 && name !== "style" && values.length === 1 && values[0] === attr.value) {
        const aliased = aliasedReference(attr.value, aliases);
        const location = locations?.[attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name] ?? locations?.[attr.name];
        if (aliased !== null && location) {
          const source = html.slice(location.startOffset, location.endOffset);
          const written = source.slice(0, source.indexOf("=") < 0 ? source.length : source.indexOf("=")).trimEnd();
          spans.push({
            start: location.startOffset,
            end: location.endOffset,
            replacement: `${written}="${aliased.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`,
          });
          continue;
        }
      }
      const missing = values
        .map(inReportReference)
        .filter((path): path is string => path !== null && !targets.has(path));
      if (missing.length === 0) continue;
      // Only an attribute whose sole problem is files that were not stored is removed. One that
      // also carries a reference the checker refuses for another reason (a path that climbs out,
      // a fetching scheme) is left whole, so removing it can never hide that refusal.
      const context = name === "style"
        ? { linkTarget: false, clickable: false, relativeTargets: targets }
        : { linkTarget: LINK_TARGET_ATTRIBUTES.has(name), clickable: isClickableDestination(tag, name), relativeTargets: targets };
      if (values.some((value) => {
        const problem = urlProblem(value, context);
        return problem !== null && problem.code !== "missing_companion";
      })) continue;
      const location = locations?.[attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name] ?? locations?.[attr.name];
      if (!location) continue;
      spans.push({ start: location.startOffset, end: location.endOffset });
      for (const path of missing) unlinked.add(path);
    }
    return true;
  });
  // One pass over the document: the retained text between removed attributes is collected in
  // order and joined once, so the work stays linear however many links a page drops. Each cut
  // also takes the whitespace before the attribute, back to the end of the previous cut.
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.replacement !== undefined) {
      parts.push(html.slice(cursor, span.start), span.replacement);
      cursor = span.end;
      continue;
    }
    let start = span.start;
    // HTML whitespace only (tab, LF, FF, CR, space): a non-breaking space is part of a preceding
    // unquoted attribute value, never a separator, and stays. And a removed attribute followed by
    // `/` keeps the whitespace before it: in `<image width=10 href="gone.svg"/>` that separator is
    // what keeps the slash out of the unquoted `width` value and the tag self-closing.
    let after = span.end;
    while (after < html.length && HTML_WHITESPACE.has(html[after]!)) after += 1;
    if (html[after] !== "/") {
      while (start > cursor && HTML_WHITESPACE.has(html[start - 1]!)) start -= 1;
    }
    parts.push(html.slice(cursor, start));
    cursor = span.end;
  }
  parts.push(html.slice(cursor));
  return { html: parts.join(""), unlinked: [...unlinked].sort() };
}

/**
 * `html` with every `<a href>` that names a file outside `targets` rewritten to the
 * `#checkout:<path>` fragment form, and the paths it rewrote.
 *
 * A managed plan saves only its own bundle files as relative links, because its page is
 * archived byte for byte and an archive re-checks its page against the files it holds. A plan
 * still has to point at files in its checkout - a mock-up under `docs/mockups/` above all - and
 * an agent writes those as plain links. This keeps the plain link working and the archive valid:
 * the link is stored as a fragment, which both checks accept and the plan reader opens as a
 * checkout file (`checkoutFragmentPath` in the dashboard). In an archive it is a dead anchor.
 *
 * Only a clickable `<a href>` whose whole value is one relative reference staying inside the
 * plan's directory is rewritten, without its query or fragment, and only when `checkoutFileExists`
 * says the checkout holds that file (or, for `docs/x.md:12`, the file before the `:line`). Anything
 * else is taken for a misspelled bundle file or checkout path and still refused, so the typo is
 * reported at save rather than becoming a link that opens nothing. Every other attribute, a link
 * that climbs out (`../`), an absolute path and every scheme keep their bytes, so the validator
 * still refuses what it refused before. Only the attribute's text changes, located by its source
 * offsets as `unlinkMissingCompanions` does.
 */
export function checkoutLinksAsFragments(
  html: string,
  targets: ReadonlySet<string>,
  checkoutFileExists: (path: string) => boolean = () => false,
): { html: string; rewritten: string[] } {
  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(html, { ...PARSER_OPTIONS, sourceCodeLocationInfo: true });
  } catch {
    return { html, rewritten: [] };
  }
  const exists = (path: string): boolean => {
    if (checkoutFileExists(path)) return true;
    const located = path.match(/^(.+?):\d+(?::\d+)?$/);
    return Boolean(located && checkoutFileExists(located[1]!));
  };
  const spans: Array<{ start: number; end: number; replacement: string }> = [];
  const rewritten = new Set<string>();
  walk(document, (node) => {
    if (!isElement(node)) return true;
    const tag = node.tagName.toLowerCase();
    for (const attr of node.attrs) {
      const name = attributeName(attr);
      if (!isClickableDestination(tag, name)) continue;
      const value = attr.value.trim();
      // `README.md:12` reads like a scheme but is a root file at a line; any other scheme is a URL.
      if (!value || value.startsWith("#") || value.startsWith("//") || (SCHEME_RE.test(value) && !ROOT_LOCATION_RE.test(value))) continue;
      const path = resolveInsideReport(value);
      // The checkout answers whether this is a link to one of its files: a file that exists is
      // linked, and anything else - a misspelled bundle name or checkout path - stays refused.
      if (!path || targets.has(path) || !exists(path)) continue;
      const location = node.sourceCodeLocation?.attrs?.[attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name]
        ?? node.sourceCodeLocation?.attrs?.[attr.name];
      if (!location) continue;
      const source = html.slice(location.startOffset, location.endOffset);
      const written = source.slice(0, source.indexOf("=") < 0 ? source.length : source.indexOf("=")).trimEnd();
      const href = checkoutFragmentHref(path);
      spans.push({
        start: location.startOffset,
        end: location.endOffset,
        replacement: `${written}="${href.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`,
      });
      rewritten.add(path);
    }
    return true;
  });
  if (spans.length === 0) return { html, rewritten: [] };
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    parts.push(html.slice(cursor, span.start), span.replacement);
    cursor = span.end;
  }
  parts.push(html.slice(cursor));
  return { html: parts.join(""), rewritten: [...rewritten].sort() };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function isText(node: Node): node is DefaultTreeAdapterTypes.TextNode {
  return node.nodeName === "#text";
}

/** parse5 keeps a foreign-content prefix separately; `xlink:href` must read as one name. */
function attributeName(attr: { name: string; prefix?: string }): string {
  const name = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
  return name.toLowerCase();
}

/**
 * Depth-first walk. Returning false from `visit` prunes the subtree, which is what makes
 * "a `<style>`'s text is not content" a single rule rather than a check at every text node.
 *
 * `<template>` content is walked for VALIDATION (a template holding a `<script>` is still a
 * script in the file) but pruned for extraction, which is why extraction lists it as
 * non-content rather than relying on the walk to skip it.
 */
function walk(root: Node, visit: (node: Node) => boolean): void {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node !== root && !visit(node)) continue;
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  }
}

function childrenOf(node: Node): ChildNode[] {
  if ("content" in node && node.content) return node.content.childNodes;
  if ("childNodes" in node && node.childNodes) return node.childNodes;
  return [];
}

function textOf(node: Node): string {
  const parts: string[] = [];
  for (const child of childrenOf(node)) {
    if (isText(child)) parts.push(child.value);
  }
  return parts.join("");
}

const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|$)/i;

function isHidden(node: Element): boolean {
  for (const attr of node.attrs) {
    const name = attributeName(attr);
    if (name === "hidden") return true;
    if (name === "aria-hidden" && attr.value.trim().toLowerCase() === "true") return true;
    if (name === "style" && HIDDEN_STYLE_RE.test(attr.value)) return true;
  }
  return false;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A `srcset` descriptor rather than a URL: `2x`, `640w`, `1.5x`. */
const SRCSET_DESCRIPTOR_RE = /^[0-9.]+[xwh]$/i;

/**
 * `srcset`, `imagesrcset`, and `ping` carry several URLs in one attribute.
 *
 * Split on WHITESPACE, not on commas, which is what the HTML srcset grammar actually says
 * and the only split that survives a `data:` URL - every base64 payload contains commas, so
 * a comma split tore one inline image into a fake scheme and a fake relative link, and
 * refused the whole report for using the ordinary responsive-image syntax.
 *
 * Each token is then either a descriptor or a URL; a trailing comma ends a candidate and is
 * stripped. Treating an unrecognised token as a URL is the safe direction - it can only
 * cause an extra check, never a skipped one.
 */
function splitUrlAttribute(name: string, raw: string): string[] {
  if (name === "srcset" || name === "imagesrcset") {
    return raw
      .split(/\s+/)
      .map((token) => token.replace(/,+$/, ""))
      .filter((token) => token !== "" && !SRCSET_DESCRIPTOR_RE.test(token));
  }
  if (name === "ping") return raw.split(/\s+/).filter((value) => value !== "");
  return [raw];
}

/**
 * Attributes whose value is a link TARGET rather than a resource to load.
 *
 * Used for one thing only: refusing a `data:` URL in a slot where a browser would treat it
 * as somewhere to GO. That rule predates the external-link allowance and is unchanged by it -
 * a `data:` link target opens attacker-authored markup with the archive's own opener, whatever
 * element carries it.
 */
const LINK_TARGET_ATTRIBUTES = new Set(["href", "action", "formaction", "ping"]);

/**
 * Whether this element+attribute pair is a destination a person must CLICK to reach.
 *
 * The pair, never the attribute alone, and that is the whole correctness argument. `href` is
 * not one kind of thing: on `<a>` it is where a click goes, and on `<link>`, SVG `<use>` and
 * SVG `<image>` it is a resource the browser fetches the moment the page opens. Keying the
 * allowance to the attribute name would therefore have let `<link rel=stylesheet
 * href="https://…">` and `<use href="https://…/x.svg#a">` through - a page that phones home on
 * open, which is precisely what this validator exists to prevent. An earlier revision of this
 * change did exactly that; `test/archive-bundle.test.ts` pins each of those elements.
 *
 * `<a href>` and NOTHING else, which is narrower than "every clickable destination" on
 * purpose. `<area href>` is a genuine one - an image-map region is an anchor with a shape -
 * and it is refused anyway, because the approved allowance names anchors and an archived
 * report that needs an external image map does not exist. `action` and `formaction` are out
 * for a second reason as well: `<form>` is a forbidden element, so neither can ever be
 * submitted, and a slot no click can reach is not a destination at all.
 *
 * The rule to apply when this list is next questioned: an element joins it only when a person
 * clicking is the ONLY way its URL is ever requested, and only when a real report needs it.
 */
function isClickableDestination(tag: string, attributeName: string): boolean {
  return attributeName === "href" && tag === "a";
}

interface UrlContext {
  /** A link target: refuses `data:`, exactly as it always has. */
  linkTarget: boolean;
  /** `<a href>` or `<area href>`: the one place an external `http(s)` reference is allowed. */
  clickable: boolean;
  relativeTargets: ReadonlySet<string> | null;
  selfContained?: boolean;
}

/**
 * Whether one URL is allowed in an archived report, and why not when it is not.
 *
 * The allowed set is small on purpose: a fragment, a bounded `data:` image in a fetching
 * slot, a relative reference that stays inside the report directory, and an `http(s)` target
 * on an `<a href>` - a destination a person can CLICK. Everything else - any other scheme, a
 * protocol-relative `//host`, a path that climbs out - is refused.
 *
 * The line the external-link allowance is drawn on is the one this file was already
 * defending: what this machine requests on somebody else's behalf when a human OPENS an
 * archive they were sent. An `<img src>` fetches on open, tells a server the page was read,
 * and does it before anyone has decided anything - so every scheme stays refused there, and
 * in every other fetching slot: a `ping` beacon, which is sent on a click without being where
 * the click goes, and every `href` that is not an anchor's - whether it is a RESOURCE
 * (`<link rel=stylesheet>`, SVG `<use>`, SVG `<image>`) or merely another way to navigate
 * (`<area>`). An `<a href="https://...">` requests
 * nothing until a person acts, and then takes them somewhere their own browser shows them.
 * Real pages cite their sources; refusing that made an archived report link to documentation
 * it could only describe.
 *
 * `data:` is unchanged in every slot. A `data:` link target is a navigation primitive rather
 * than a reference - it opens attacker-authored markup with the archive's own opener - and
 * an inline image is still bounded and still limited to image and font payloads.
 */
function urlProblem(raw: string, context: UrlContext): ArchiveHtmlProblem | null {
  const value = raw.trim();
  if (value === "") return null;
  if (value.startsWith("#")) return null;
  if (value.startsWith("//")) {
    return { code: "protocol_relative_url", message: "a protocol-relative URL would fetch from the network" };
  }
  const scheme = SCHEME_RE.exec(value)?.[0]?.slice(0, -1).toLowerCase();
  if (scheme) {
    if (context.clickable && (scheme === "http" || scheme === "https")) return null;
    if (scheme !== "data") {
      return { code: "external_url", message: `the ${scheme}: scheme is not allowed in an archived report` };
    }
    if (context.linkTarget) {
      return { code: "data_navigation", message: "a data: URL cannot be a link target in an archived report" };
    }
    if (value.length > MAX_DATA_URL_CHARS) {
      return { code: "data_url_too_large", message: "an inline data: resource exceeds its size limit" };
    }
    if (!/^data:(?:image\/|font\/)/i.test(value)) {
      return { code: "data_url_kind", message: "only inline image and font data: resources are allowed" };
    }
    return null;
  }
  if (context.selfContained && !context.clickable) return { code: "relative_resource", message: "managed plan resources must be inline; only navigation may use relative links" };
  const resolved = resolveInsideReport(value);
  if (!resolved) {
    return { code: "escaping_link", message: "a relative link leaves the report directory" };
  }
  if (context.relativeTargets && !context.relativeTargets.has(resolved)) {
    return {
      code: "missing_companion",
      message: `a relative link names a file that is not in the report directory: ${resolved.slice(0, 1024)} (not selected for capture)`,
    };
  }
  return null;
}

/**
 * `raw` with its path replaced by the alias target when the path it names is an alias, keeping
 * the query and fragment; null when it names no alias.
 */
function aliasedReference(raw: string, aliases: ReadonlyMap<string, string>): string | null {
  const value = raw.trim();
  const path = inReportReference(value);
  const target = path === null ? undefined : aliases.get(path);
  if (target === undefined) return null;
  const cut = value.search(/[?#]/);
  return cut < 0 ? target : `${target}${value.slice(cut)}`;
}

/** The reference values one attribute carries, as the checker reads them. */
function referenceValues(name: string, value: string): string[] {
  if (name === "style") return cssReferences(value);
  return URL_ATTRIBUTES.has(name) ? splitUrlAttribute(name, value) : [];
}

/**
 * The report-directory path a plain relative reference names, or null for anything else: an
 * empty value, a fragment, a scheme, a protocol-relative URL or a path that climbs out.
 */
function inReportReference(raw: string): string | null {
  const value = raw.trim();
  if (value === "" || value.startsWith("#") || value.startsWith("//") || SCHEME_RE.test(value)) return null;
  return resolveInsideReport(value);
}

/**
 * Resolve a relative reference against `report/report.html`, returning its path within the
 * report directory or null when it escapes.
 *
 * Hand-resolved rather than via `new URL(value, base)` because a base URL forces a scheme,
 * and every scheme brings its own normalization quirks (backslashes, percent-decoding,
 * authority parsing) that a containment check must not inherit. The rules here are exactly
 * the ones `validateArchivePath` enforces on the manifest side, so a link and a stored
 * path cannot disagree about what "inside" means.
 */
function resolveInsideReport(raw: string): string | null {
  const withoutFragment = raw.split("#")[0] ?? "";
  const withoutQuery = withoutFragment.split("?")[0] ?? "";
  if (withoutQuery === "") return null;
  if (withoutQuery.startsWith("/") || withoutQuery.includes("\\")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const out: string[] = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.length === 0 ? null : out.join("/");
}

/**
 * Every reference a stylesheet could fetch, found by scanning rather than by pattern.
 *
 * A regex was the first attempt and it was wrong in a way that failed OPEN. `url\(\s*(['"]?)
 * ([^'")]*)\1\s*\)` cannot match a quoted URL containing a `)`: the character class stops at
 * the paren, the backreference then fails, and the match is abandoned - so
 * `url("http://host/a)b.png")` produced no finding at all and a real browser fetched it.
 * `image-set("http://…")` contains no `url(` token to match in the first place.
 *
 * So this walks the text instead, tracking string state, and reports two things:
 *
 * 1. every `url()` value and every `@import` target, resolved through the same `urlProblem`
 *    an attribute goes through - so a relative stylesheet reference has to name a captured
 *    companion, exactly like a relative `<img src>`;
 * 2. every STRING LITERAL that begins with a scheme or `//`, wherever it appears. That is
 *    the net for the next `image-set()` - a CSS function this build has never heard of that
 *    takes a URL as a string. The cost is that `content: "https://example.com"` as display
 *    text is refused; the report can write that URL in its own markup instead.
 *
 * Comments are skipped so a commented-out `url()` is not reported, and so a `/* *\/` cannot
 * hide one either.
 */
function cssProblems(css: string, relativeTargets: ReadonlySet<string> | null, selfContained = false): ArchiveHtmlProblem[] {
  const problems: ArchiveHtmlProblem[] = [];
  // Every reference a stylesheet carries is fetched when the page opens, however it is
  // spelled, so CSS is entirely a fetching slot and the navigational allowance never
  // reaches it.
  for (const value of cssReferences(css)) {
    const problem = urlProblem(value, { linkTarget: false, clickable: false, relativeTargets, selfContained });
    if (problem) problems.push(problem);
  }
  return problems;
}

/** Every reference value `cssProblems` checks, in order, as written. */
function cssReferences(css: string): string[] {
  return cssReferenceTokens(css).map((token) => token.value);
}

/**
 * One reference a stylesheet makes, with where it sits in the stylesheet's own text.
 *
 * `url` is a `url(...)` token, `import` an `@import` target (a `url(...)` or a quoted string), and
 * `literal` a scheme-bearing string. A bare `@import` target the scanner can only read with a
 * pattern has no span (`start` and `end` are -1): it is checked, but never rewritten.
 */
interface CssReferenceToken {
  value: string;
  kind: "url" | "import" | "literal";
  start: number;
  end: number;
  /**
   * For an `@import`, the whole rule: from `@import` through its closing `;` (or the end of the
   * stylesheet when it has none). Rewriting removes the rule, never just its target.
   */
  ruleStart?: number;
  ruleEnd?: number;
}

/** The end of the `@import` rule whose target ends at `from`: just past its `;`. */
function importRuleEnd(css: string, from: number): number {
  for (let i = from; i < css.length; i += 1) {
    const char = css[i]!;
    if (char === ";") return i + 1;
    // A block opener or closer before any `;` means the rule was never terminated: stop at the
    // target so nothing beyond it is touched.
    if (char === "{" || char === "}") return from;
  }
  return css.length;
}

/** Every reference value `cssProblems` checks, in order, with its span in `css`. */
function cssReferenceTokens(css: string): CssReferenceToken[] {
  const tokens: CssReferenceToken[] = [];

  let i = 0;
  while (i < css.length) {
    const char = css[i]!;
    if (char === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const literal = readCssString(css, i, char);
      // Only scheme-bearing literals: an ordinary `font-family: "Inter"` or a `content: "→"`
      // is not a reference, and refusing every string would refuse every stylesheet.
      if (SCHEME_RE.test(literal.value) || literal.value.startsWith("//")) {
        tokens.push({ value: literal.value, kind: "literal", start: i, end: literal.end });
      }
      i = literal.end;
      continue;
    }
    if (startsWithAt(css, i, "url(")) {
      const value = readCssFunctionArgument(css, i + 4);
      tokens.push({ value: value.value, kind: "url", start: i, end: value.end });
      i = value.end;
      continue;
    }
    if (startsWithAt(css, i, "@import")) {
      let j = i + 7;
      while (j < css.length && /\s/.test(css[j]!)) j += 1;
      if (startsWithAt(css, j, "url(")) {
        const value = readCssFunctionArgument(css, j + 4);
        tokens.push({ value: value.value, kind: "import", start: j, end: value.end, ruleStart: i, ruleEnd: importRuleEnd(css, value.end) });
        i = value.end;
        continue;
      }
      if (css[j] === '"' || css[j] === "'") {
        const literal = readCssString(css, j, css[j]!);
        tokens.push({ value: literal.value, kind: "import", start: j, end: literal.end, ruleStart: i, ruleEnd: importRuleEnd(css, literal.end) });
        i = literal.end;
        continue;
      }
      const target = /^\s*(['"]?)([^'")\s;]*)\1/.exec(css.slice(i + 7));
      if (target?.[2]) tokens.push({ value: target[2], kind: "import", start: -1, end: -1 });
      i += 7;
      continue;
    }
    i += 1;
  }
  return tokens;
}

function startsWithAt(text: string, index: number, token: string): boolean {
  return text.slice(index, index + token.length).toLowerCase() === token;
}

/** Read a CSS string literal starting at its opening quote, honouring backslash escapes. */
function readCssString(css: string, start: number, quote: string): { value: string; end: number } {
  let out = "";
  let i = start + 1;
  while (i < css.length) {
    const char = css[i]!;
    if (char === "\\") {
      out += css[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (char === quote) return { value: out, end: i + 1 };
    out += char;
    i += 1;
  }
  return { value: out, end: css.length };
}

/** Read one `url(...)` argument, quoted or bare, from just after the opening paren. */
function readCssFunctionArgument(css: string, start: number): { value: string; end: number } {
  let i = start;
  while (i < css.length && /\s/.test(css[i]!)) i += 1;
  const char = css[i];
  if (char === '"' || char === "'") {
    const literal = readCssString(css, i, char);
    const close = css.indexOf(")", literal.end);
    return { value: literal.value, end: close < 0 ? css.length : close + 1 };
  }
  const close = css.indexOf(")", i);
  const end = close < 0 ? css.length : close;
  return { value: css.slice(i, end).trim(), end: end + 1 };
}
