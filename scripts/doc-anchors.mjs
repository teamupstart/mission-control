// The one heading-anchor resolver for repository Markdown.
//
// Two readers need the same answer to "which anchors does this document have": the CI link
// check (`scripts/check-doc-links.mjs`) and the Copilot knowledge generator
// (`scripts/copilot-knowledge.ts`), which extracts doc sections by anchor and refuses a recipe
// that cites an anchor the docs no longer have. A copy in each would let a recipe pass the
// generator while its link failed the check, or the reverse.

// GitHub lowercases a heading, hyphenates its whitespace, and keeps `[\w-]`, so an underscore
// survives into the anchor. It is the one marker character that is also an ordinary identifier
// character - `MODULE_NOT_FOUND` and `app_config` reach the slugger intact - so stripping it
// alongside the emphasis markers produced anchors GitHub never renders.
export function slug(heading) {
  return heading
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*~]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "");
}

/**
 * Every anchor a link may name: each heading's anchor as `markdownSections` resolves it (outside
 * fenced code, with the `-1`, `-2` suffix of a repeated heading) and each explicit `<a id>`.
 */
export function anchors(markdown) {
  const result = new Set(markdownSections(markdown).map((section) => section.anchor));
  for (const match of markdown.matchAll(/<a\s+[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) result.add(match[1]);
  return result;
}

/**
 * The document split at its headings, outside fenced code.
 *
 * `text` runs from the heading to the next heading of the same or a higher level, so it includes
 * the subsections. `ownText` stops at the next heading of any level, so the `ownText` of every
 * section, in order, is the whole document once. A repeated heading gets GitHub's `-1`, `-2`
 * suffix, which keeps every anchor in one document unique. Text before the first heading is not
 * a section.
 */
export function markdownSections(markdown) {
  const lines = markdown.split("\n");
  const headings = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence) {
      if (marker?.[0] === fence.character && marker.length >= fence.width && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = { character: marker[0], width: marker.length };
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) headings.push({ index, level: heading[1].length, title: heading[2].trim() });
  }
  const seen = new Map();
  return headings.map((heading, position) => {
    const base = slug(heading.title);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    let end = lines.length;
    for (const next of headings.slice(position + 1)) {
      if (next.level <= heading.level) {
        end = next.index;
        break;
      }
    }
    return {
      anchor: count === 0 ? base : `${base}-${count}`,
      level: heading.level,
      title: heading.title,
      text: lines.slice(heading.index, end).join("\n").trimEnd(),
      ownText: lines.slice(heading.index, headings[position + 1]?.index ?? lines.length).join("\n").trimEnd(),
    };
  });
}
