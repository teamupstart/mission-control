import { CONTEXT_NOTICE_LABELS } from "@shared/context-fit.ts";
import type { Session, SessionContextNotice } from "@shared/types.ts";

/** A session's context notices, the start's first: why it runs without connectors, then why its last turn did not fit. */
export function sessionContextNotices(session: Pick<Session, "connectorsNotice" | "contextNotice"> | null | undefined): SessionContextNotice[] {
  return [session?.connectorsNotice, session?.contextNotice].filter((notice): notice is SessionContextNotice => !!notice);
}

/**
 * Why a resident's live run started without its connectors, and why its last turn did not fit
 * the model's context window, each with what to change (`Session.connectorsNotice`,
 * `Session.contextNotice`). Drawn under the run's status on the Residents page for as long as
 * each stands. See `docs/residents.md#when-a-launch-would-not-fit`.
 */
export function ResidentContextNotice({ notices }: { notices: readonly SessionContextNotice[] }): React.JSX.Element | null {
  if (notices.length === 0) return null;
  return (
    <>
      {notices.map((notice) => (
        <p key={notice.kind} className="resident-context-notice" role="alert">
          <span className="resident-context-notice-kind">{CONTEXT_NOTICE_LABELS[notice.kind]}</span>
          {notice.message}
        </p>
      ))}
    </>
  );
}
