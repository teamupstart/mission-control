import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ReportBrief } from "@shared/reports.ts";
import type { SpokenNameIdentity } from "@shared/voice-names.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { InlineLinks } from "./InlineLinks.tsx";
import { PlanView } from "./PlanView.tsx";

// How a Report or a Reply reads under `report-briefs` and `reply-briefs`. Nothing here picks sentences
// out of the text: it leads with the brief its agent wrote, or is shown as written.

/** Pixels hidden by a clip before it is worth offering: never a button that reveals one line. */
const MIN_HIDDEN_PX = 60;

/**
 * The text as its agent wrote it. A long one is clipped by `.inbox-as-written.is-clipped`, whose
 * `--clip-height` is the one statement of how tall that is, and opens with Show the rest.
 */
export function AsWritten({ id, markdown, author }: {
  id: string;
  markdown: string;
  author: SpokenNameIdentity;
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const node = box.current;
    const content = node?.firstElementChild;
    if (!node || !content) return;
    const measure = () => {
      const limit = Number.parseFloat(getComputedStyle(node).getPropertyValue("--clip-height"));
      setLong(content.getBoundingClientRect().height > limit + MIN_HIDDEN_PX);
    };
    measure();
    // The pane can be resized and images arrive late, and either changes how much there is.
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [markdown]);
  const clipped = long && !expanded;
  return (
    <>
      <div
        ref={box}
        id={id}
        className={`inbox-as-written${clipped ? " is-clipped" : ""}`}
        // Tab or find-in-page can reach text below the clip, and the browser then scrolls the clipped
        // box, which has no scrollbar to scroll back with. Open the text and keep that place in view.
        onScroll={(event) => {
          if (!clipped || event.currentTarget.scrollTop === 0) return;
          flushSync(() => setExpanded(true));
          const focused = document.activeElement;
          if (event.currentTarget.contains(focused)) focused?.scrollIntoView({ block: "nearest" });
        }}
      >
        <PlanView markdown={markdown} />
      </div>
      {long && (
        <InboxActionButton
          action="toggle-full-text"
          name={author}
          label={expanded ? "Show less" : "Show the rest"}
          className="btn btn-ghost inbox-reading-toggle"
          tooltip={expanded ? "Clip this text again" : "Show all of this text. Does not mark it read"}
          ariaExpanded={expanded}
          ariaControls={id}
          onClick={() => setExpanded((current) => !current)}
        />
      )}
    </>
  );
}

/** A report's or a reply's brief, with the full text one press away beneath it. */
export function Briefed({ noun, id, brief, markdown, author }: {
  noun: "report" | "reply";
  id: string;
  brief: ReportBrief;
  markdown: string;
  author: SpokenNameIdentity;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <p className="report-brief-outcome"><InlineLinks text={brief.outcome} /></p>
      <dl className="report-brief-lines">
        <div className={brief.needsYou ? "is-needed" : "is-clear"}>
          <dt>For you</dt>
          <dd><InlineLinks text={brief.needsYou ?? "Nothing needed."} /></dd>
        </div>
        {brief.watchOut && (
          <div className="is-warning">
            <dt>Watch out</dt>
            <dd><InlineLinks text={brief.watchOut} /></dd>
          </div>
        )}
      </dl>
      <div className="report-brief-full">
        <InboxActionButton
          action="toggle-full-text"
          name={author}
          label={expanded ? `Hide full ${noun}` : `Full ${noun}`}
          className="btn btn-ghost inbox-reading-toggle"
          tooltip={expanded ? `Hide the full ${noun} and keep the brief` : `Show the full ${noun} under the brief. Does not mark it read`}
          ariaExpanded={expanded}
          ariaControls={expanded ? id : undefined}
          onClick={() => setExpanded((current) => !current)}
        />
        {expanded && <div id={id}><PlanView markdown={markdown} /></div>}
      </div>
    </>
  );
}
