import { useEffect, useState } from "react";
import { FOCUSED_INBOX_FLAG_ID, REPLY_BRIEFS_FLAG_ID, REPORT_BRIEFS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { buildInboxWrittenPreview } from "@shared/inbox/preview.ts";
import type { ReportBrief } from "@shared/reports.ts";
import type { SpokenNameIdentity } from "@shared/voice-names.ts";
import { useInboxWrittenDetail } from "../lib/inbox-categories.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { AsWritten, Briefed } from "./InboxReading.tsx";
import { PlanView } from "./PlanView.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Shared safe preview for individual Reply and Report bodies under the `focused-inbox` preview.
 *
 * When `focused-inbox` is off, renders `<PlanView markdown={markdown} />` unchanged.
 * When on, shows the deterministic Concise (2-sentence) or Detailed (5-sentence) preview with
 * separately visible material caveats and references, an explicit overflow label, and a keyboard-
 * reachable Show full text / Show preview toggle for this reading only. Never mutates the original
 * text and never marks an item read.
 *
 * With `report-briefs` on as well, a report with a `brief` leads with it and everything else is
 * shown as written (`InboxReading.tsx`); the extracted preview below is not used. `reply-briefs`
 * does the same for a Reply, on its own switch: a caller passes `brief` when it wants one drawn.
 *
 * Optional `reason` reserves an accessible status/reason slot for Phase 2 delivery reasons.
 */
export function InboxWrittenPreview({
  id,
  noun,
  markdown,
  brief,
  author,
  reason = null,
}: {
  id: string;
  /** Whose text this is, which decides the preview flag that applies to it. */
  noun: "report" | "reply";
  markdown: string;
  /** The writing agent's own brief. Drawn only under this noun's own flag. */
  brief?: ReportBrief;
  author: SpokenNameIdentity;
  reason?: string | null;
}): React.JSX.Element {
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const reportBriefs = useFeatureFlag(REPORT_BRIEFS_FLAG_ID);
  const replyBriefs = useFeatureFlag(REPLY_BRIEFS_FLAG_ID);
  const [detail] = useInboxWrittenDetail();
  const [expanded, setExpanded] = useState(false);

  // Reset the local reading toggle whenever a different item mounts into this slot.
  useEffect(() => {
    setExpanded(false);
  }, [id]);

  if (!focusedInbox) {
    return <PlanView markdown={markdown} />;
  }

  const fullId = `inbox-full-text-${id}`;

  const briefs = noun === "reply" ? replyBriefs : reportBriefs;
  // `report-briefs` shows a Reply as written too, so it never sits beside a card of extracts.
  if (briefs || reportBriefs) {
    return (
      <div className="inbox-reading">
        {reason && <p className="inbox-written-preview-reason dim">{reason}</p>}
        {brief && briefs
          ? <Briefed key={id} noun={noun} id={fullId} brief={brief} markdown={markdown} author={author} />
          : <AsWritten key={id} id={fullId} markdown={markdown} author={author} />}
      </div>
    );
  }

  const preview = buildInboxWrittenPreview(markdown, detail);

  if (!preview.hasOverflow) {
    return (
      <div className="inbox-written-preview is-complete" data-detail={detail}>
        {reason && <p className="inbox-written-preview-reason dim">{reason}</p>}
        <PlanView markdown={markdown} />
      </div>
    );
  }

  return (
    <div
      className={`inbox-written-preview${expanded ? " is-expanded" : ""}`}
      data-detail={detail}
    >
      {reason && <p className="inbox-written-preview-reason dim">{reason}</p>}
      <div id={fullId} className="inbox-written-preview-content">
        {expanded ? (
          <PlanView markdown={markdown} />
        ) : (
          <>
            {preview.lead && <p className="inbox-written-preview-lead">{preview.lead}</p>}
            {preview.exceptions.length > 0 && (
              <div className="inbox-written-preview-band inbox-written-preview-exceptions" role="region" aria-label="Exceptions and caveats">
                <span className="inbox-written-preview-label">Caveats</span>
                <ul className="inbox-written-preview-list">
                  {preview.exceptions.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
            {preview.references.length > 0 && (
              <div className="inbox-written-preview-band inbox-written-preview-refs" role="region" aria-label="References">
                <span className="inbox-written-preview-label">References</span>
                <ul className="inbox-written-preview-ref-list">
                  {preview.references.map((ref) => (
                    <li key={`${ref.kind}:${ref.kind === "url" ? ref.href : ref.label}`}>
                      {ref.kind === "url" ? (
                        <Tooltip label={`Open ${ref.href} in your browser`}>
                          <a href={ref.href} target="_blank" rel="noreferrer noopener">{ref.label}</a>
                        </Tooltip>
                      ) : (
                        <code>{ref.label}</code>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
      <div className="inbox-written-preview-bar">
        <span className="inbox-written-preview-meta dim">
          {expanded ? "Showing full text for this reading." : preview.overflowLabel}
        </span>
        <InboxActionButton
          action="toggle-full-text"
          name={author}
          label={expanded ? "Show preview" : "Show full text"}
          className="btn btn-ghost inbox-preview-toggle"
          tooltip={
            expanded
              ? "Collapse back to the preview for this item"
              : "Show the full retained Markdown for this reading only. Does not mark it read"
          }
          ariaExpanded={expanded}
          ariaControls={fullId}
          onClick={() => setExpanded((current) => !current)}
        />
      </div>
    </div>
  );
}
