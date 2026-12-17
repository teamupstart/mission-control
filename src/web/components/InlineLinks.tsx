import { Fragment } from "react";
import { parseInlineLinks } from "@shared/inbox-links.ts";
import { resolveInputReviewQuestion } from "@shared/request-input.ts";
import type { ReviewItem } from "@shared/types.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Render inline external Markdown links `[label](https://...)` and bare `http(s)://` URLs
 * inside single-line or inline Inbox surfaces (decision questions, option labels and details,
 * headings, and meanwhile lines) without turning surrounding text into block-level Markdown.
 *
 * Only `http:` and `https:` URLs become clickable anchors, opened safely in a new tab with
 * `rel="noreferrer noopener"`. Blocked schemes (`javascript:`, `data:`, `file:`, `vbscript:`)
 * stay inert plain text. Clicking a link stops propagation so a link inside a `<label>`
 * opens without toggling the enclosing radio or checkbox.
 */
export function InlineLinks({ text }: { text: string }): React.JSX.Element {
  const segments = parseInlineLinks(text);
  if (segments.length === 0) return <></>;
  if (segments.length === 1 && segments[0]!.kind === "text") return <>{segments[0]!.text}</>;
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === "text") return <Fragment key={index}>{segment.text}</Fragment>;
        if (segment.kind === "blocked") return <Fragment key={index}>{segment.label}</Fragment>;
        return (
          <Tooltip key={index} label={segment.href}>
            <a
              className="inline-ext-link"
              href={segment.href}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => event.stopPropagation()}
            >
              {segment.label}
            </a>
          </Tooltip>
        );
      })}
    </>
  );
}

/**
 * Shared heading-text renderer for review cards (pending, intent, asked, closed, answered, and
 * snoozed).
 *
 * Keeps generated plain preview titles and unrecovered clipped legacy previews as plain text so
 * URLs embedded inside stripped Markdown link labels or truncated mid-URL never become incorrect
 * bare-URL destinations, while rendering authored titles through `InlineLinks`. Surfaces that do
 * not display the full review body pass `preferOriginalQuestion` so recovered original questions
 * render clickable links while unrecovered clipped previews stay inert plain text.
 */
export function ReviewTitleText({
  review,
  preferOriginalQuestion = false,
}: {
  review: Pick<ReviewItem, "kind" | "title" | "body" | "decisions" | "question">;
  preferOriginalQuestion?: boolean;
}): React.JSX.Element {
  const resolved = resolveInputReviewQuestion(review);
  if (preferOriginalQuestion) {
    return resolved.linkable ? <InlineLinks text={resolved.text} /> : <>{resolved.text}</>;
  }
  if (review.kind === "input" && (!resolved.linkable || resolved.text !== review.title)) {
    return <>{review.title}</>;
  }
  return <InlineLinks text={review.title} />;
}
