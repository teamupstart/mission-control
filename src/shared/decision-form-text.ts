/**
 * Reading a multi-decision review's body one decision at a time. A retro's memory review is one: its
 * decisions are the memories, each named by its slug, and its body holds every memory's full text under a
 * heading. The pane's form and the retro band both read it through here, so a memory is shown as written.
 * Pure and browser-safe.
 */

/** Whether `text` holds `slug` as a whole word, not as the start or end of a longer slug. */
function containsWhole(text: string, slug: string): boolean {
  const word = (char: string | undefined): boolean => char !== undefined && /[\w-]/.test(char);
  for (let at = text.indexOf(slug); at !== -1; at = text.indexOf(slug, at + 1)) {
    if (!word(text[at - 1]) && !word(text[at + slug.length])) return true;
  }
  return false;
}

/**
 * The part of the review's body that belongs to one decision: the section under the heading that
 * names it (by the decision's id, which a retro sets to the memory's slug, or by its question),
 * through its subsections to the next heading of the same or a higher level. The whole body when no
 * heading names the decision, so the person never reads less than the review says.
 */
export function sectionFor(body: string, decision: { id: string; question: string }): string {
  const lines = body.split(/\r?\n/);
  const headings: { index: number; level: number; title: string }[] = [];
  // The open code block's fence: a block closes only with the same character, at least as long,
  // so a three-backtick line inside a four-backtick block is still code.
  let fence: { char: string; length: number } | null = null;
  lines.forEach((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    let inCode = fence !== null;
    if (marker) {
      const run = marker[1]!;
      if (fence === null) {
        fence = { char: run[0]!, length: run.length };
        inCode = true;
      } else if (run[0] === fence.char && run.length >= fence.length && marker[2]!.trim() === "") {
        fence = null;
      }
    }
    const found = inCode ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (found) headings.push({ index, level: found[1]!.length, title: found[2]!.toLowerCase() });
  });
  const id = decision.id.toLowerCase();
  const question = decision.question.toLowerCase();
  // A whole slug only (`review-evidence` is not inside `review-evidence-needs-the-pr`), and exactly one
  // heading: an ambiguous match shows the whole review rather than another memory's text.
  const byId = headings.filter((h) => containsWhole(h.title, id));
  const matches = byId.length > 0 ? byId : headings.filter((h) => h.title !== "" && h.title === question);
  const named = matches.length === 1 ? matches[0] : undefined;
  if (!named) return body.trim();
  const next = headings.find((h) => h.index > named.index && h.level <= named.level);
  return lines.slice(named.index, next ? next.index : lines.length).join("\n").trim();
}


/**
 * The words a memory is listed by: the heading of its section without numbering, markup or its own slug,
 * else the slug (the decision's id), so a row never reads as a question.
 */
export function memoryTitleOf(body: string, decision: { id: string; question: string }): string {
  const section = sectionFor(body, decision);
  // No heading names the decision: the section is the whole review, whose first heading is not this memory's.
  const heading = section === body.trim() ? "" : /^#{1,6}\s+(.*?)\s*#*\s*$/m.exec(section)?.[1] ?? "";
  const words = heading
    .replace(/[`*_]/g, "")
    .replace(/^(?:memory\s*)?\d+\s*[.):-]\s*/i, "")
    .replace(decision.id, "")
    .replace(/^[\s:\-\u2013\u2014()]+|[\s:\-\u2013\u2014()]+$/g, "");
  return words || decision.id;
}
