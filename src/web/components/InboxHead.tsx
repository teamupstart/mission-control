import type { HTMLAttributes, ReactNode } from "react";
import { quotedReferenceName } from "@shared/voice-names.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import type { InboxSubject } from "../lib/inbox-subject.ts";
import { CallSignMark } from "./layouts/CallSignMark.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The inbox's one naming layout (`docs/attention-and-alerts.md`, "One name for an agent").
 *
 * `InboxSubjectName` is a list row's first line: the call sign chip, or a row's kind glyph when it
 * is not about a session, then the session name, cut short with the full name on hover.
 * `InboxHead` is the head of every item in the detail pane: the session name on its own line,
 * wrapped in full, with the item's actions at its right, and a second line reading
 * "call sign · time · kind" and the kind's own facts. It replaces each card's own name line, so
 * the pane names its agent once.
 *
 * An untitled session (`InboxSubject.untitled`) with a call sign is named by the call sign alone.
 */

/**
 * The session name, in a resident's board colour. The rest of its props reach the `<strong>`, so
 * the shared `Tooltip` wrapping it can attach its hover and focus handlers and its description.
 */
function SubjectName({
  subject,
  className,
  ...rest
}: { subject: InboxSubject; className: string } & Omit<HTMLAttributes<HTMLElement>, "className" | "style">): React.JSX.Element {
  const classes = [className, subject.colorId ? "agent-name-resident" : null, subject.untitled ? "is-untitled" : null]
    .filter(Boolean)
    .join(" ");
  return (
    <strong className={classes} style={subject.colorId ? residentAccentStyle(subject.colorId) : undefined} {...rest}>
      {subject.name}
    </strong>
  );
}

/** Whether the call sign stands in for the session name: an untitled session that has one. */
function callSignOnly(subject: InboxSubject): boolean {
  return subject.untitled === true && subject.callSign !== undefined;
}

/** A list row's subject: the call sign chip (or the kind glyph), then the session name. */
export function InboxSubjectName({ subject }: { subject: InboxSubject }): React.JSX.Element {
  return (
    <span className="inbox-subject">
      {subject.callSign ? (
        <CallSignMark name={quotedReferenceName(subject.callSign)} style="chip" />
      ) : (
        subject.glyph && <span className="inbox-subject-glyph" aria-hidden>{subject.glyph}</span>
      )}
      {/* Cut short in the row, so the shared tooltip carries the whole name; the pane header wraps it in full. */}
      {!callSignOnly(subject) && (
        <Tooltip label={subject.name}>
          <SubjectName subject={subject} className="inbox-subject-name" />
        </Tooltip>
      )}
    </span>
  );
}

/**
 * The head of an item in the pane. `lead` is the agent's dot or the kind's glyph; `facts` are the
 * second line's parts after the call sign (the age, the kind, the kind's own facts), empty ones
 * left out; `actions` sit at the right of the name and move under it when the pane is narrow.
 */
export function InboxHead({
  subject,
  lead,
  facts,
  actions,
  context,
}: {
  subject: InboxSubject;
  lead?: ReactNode;
  facts: readonly (ReactNode | null | false | undefined)[];
  actions?: ReactNode;
  /** A run's context for a competitor session (`item.context`), drawn as its pill. */
  context?: string | null;
}): React.JSX.Element {
  const only = callSignOnly(subject);
  const parts = facts.filter((fact): fact is ReactNode => fact !== null && fact !== false && fact !== undefined && fact !== "");
  return (
    <header className="inbox-head">
      <div className="inbox-head-line">
        {lead ?? (subject.glyph && <span className="inbox-glyph" aria-hidden>{subject.glyph}</span>)}
        {only ? (
          <strong className="inbox-head-name inbox-head-callsign">{subject.callSign}</strong>
        ) : (
          <SubjectName subject={subject} className="inbox-head-name" />
        )}
        {context && <span className="inbox-context">{context}</span>}
        {actions && <span className="inbox-head-actions">{actions}</span>}
      </div>
      <div className="inbox-head-facts">
        {subject.callSign && !only && <CallSignMark name={quotedReferenceName(subject.callSign)} style="inline" />}
        {parts.map((part, index) => (
          <span key={index} className="inbox-head-fact">{part}</span>
        ))}
      </div>
    </header>
  );
}
