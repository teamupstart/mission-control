import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Search, Settings } from "lucide-react";
import { ICON_SIZES, Icon } from "../src/web/components/Icon.tsx";

// What is at stake: `<Icon />` is the one contract every later restyle phase draws chrome icons
// through. An icon that a screen reader announced would put a second, unlabelled name inside a
// control whose accessible name Playwright and assistive tech already rely on; a size that
// drifted would break the uniform 10 / 12 / 14 / 16px scale the icons exist to give.

function svgAttributes(markup: string): string {
  const open = /^<svg([^>]*)>/.exec(markup);
  assert.ok(open, `expected an <svg> root, got ${markup.slice(0, 80)}`);
  return open[1]!;
}

function attribute(attrs: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];
}

test("the size scale is the four steps the restyle names", () => {
  assert.deepEqual(ICON_SIZES, { xs: 10, sm: 12, md: 14, lg: 16 });
});

test("an icon is decorative, 14px and stroked at 1.75 by default", () => {
  const attrs = svgAttributes(renderToStaticMarkup(createElement(Icon, { icon: Search })));
  assert.equal(attribute(attrs, "aria-hidden"), "true");
  assert.equal(attribute(attrs, "width"), "14");
  assert.equal(attribute(attrs, "height"), "14");
  assert.equal(attribute(attrs, "stroke-width"), "1.75");
});

test("every named size renders at its pixel value and stays hidden from assistive tech", () => {
  for (const [size, px] of Object.entries(ICON_SIZES) as [keyof typeof ICON_SIZES, number][]) {
    const attrs = svgAttributes(renderToStaticMarkup(createElement(Icon, { icon: Settings, size })));
    assert.equal(attribute(attrs, "width"), String(px), `${size} width`);
    assert.equal(attribute(attrs, "height"), String(px), `${size} height`);
    assert.equal(attribute(attrs, "aria-hidden"), "true", `${size} is announced`);
  }
});

test("a caller's stroke and class reach the svg, and the icon never gains a name of its own", () => {
  const markup = renderToStaticMarkup(createElement(Icon, { icon: Search, size: "lg", strokeWidth: 2, className: "tb-icon" }));
  const attrs = svgAttributes(markup);
  assert.equal(attribute(attrs, "stroke-width"), "2");
  assert.match(attribute(attrs, "class") ?? "", /\btb-icon\b/);
  assert.doesNotMatch(markup, /aria-label|<title>/);
});
