import { splitForHighlight } from "../lib/documentFind.ts";

/** The part of a find hit the highlighter needs: where it is, and the key a jump looks it up by. */
export interface HighlightHit {
  key: string;
  start: number;
  end: number;
}

/**
 * Text with its matches wrapped in `<mark>`.
 *
 * Rendered as React children rather than by injecting elements into the DOM. The
 * design exploration did the latter, which is correct for a static page and wrong
 * here: React owns these nodes, so a streamed turn arriving would destroy injected
 * marks, and mutating React-owned children can trip the reconciler outright.
 *
 * `data-find-key` is what the scroll-into-view effect queries, so the anchor a jump
 * lands on is the very span being highlighted rather than the turn around it.
 *
 * The drawn text is always the whole of `text`, in order: the spans and marks only split it, so
 * a reader that copies the element's text gets the string it was given.
 */
export function Highlighted({
  text,
  hits,
  currentKey,
}: {
  text: string;
  hits: readonly HighlightHit[];
  currentKey: string | null;
}): React.JSX.Element {
  const segments = splitForHighlight(
    text,
    hits.map((h) => ({ start: h.start, end: h.end })),
  );
  // By start offset, once: a long text can hold tens of thousands of matches, and a lookup per
  // segment through the array would be quadratic. The first hit at an offset wins, as a scan would.
  const byStart = new Map<number, HighlightHit>();
  for (const hit of hits) if (!byStart.has(hit.start)) byStart.set(hit.start, hit);
  return (
    <>
      {segments.map((seg, i) => {
        if (!seg.isMatch) return <span key={i}>{seg.text}</span>;
        const hit = byStart.get(seg.start);
        const isCurrent = hit != null && hit.key === currentKey;
        return (
          <mark
            key={i}
            className={`find-hit${isCurrent ? " is-current" : ""}`}
            data-find-key={hit?.key}
          >
            {seg.text}
          </mark>
        );
      })}
    </>
  );
}
