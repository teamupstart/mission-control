// The audit record every workflow library write leaves (C7 in
// `docs/plans/mcp-workflow-authoring/phased-plan.md`): one `workflow_library_write` session event,
// logged under the requesting session's id, with who caused the outcome named in `actor`.
//
// Deliberately free of route and MCP caller types. A direct write passes its caller's session id
// and `session:<id>`, and Phase 4's review path passes a proposal's stored requester and the
// answering actor, after the requester may have gone. `logEvent` needs no live session.
import {
  WORKFLOW_LIBRARY_WRITE_EVENT,
  type WorkflowLibraryWriteRecord,
} from "@shared/workflow-library-mcp.ts";
import { logEvent } from "../db.ts";

export interface LibraryWriteEntry extends WorkflowLibraryWriteRecord {
  /** The requesting session, which the event is logged under. */
  sessionId: string;
}

/**
 * The audit row could not be written. The write it records is rolled back with it, so a caller
 * that sees this knows nothing changed; any other exception is a different failure and is not
 * reported as one.
 */
export class LibraryAuditWriteError extends Error {
  constructor(cause: unknown) {
    super("The workflow library audit row could not be written.", { cause });
    this.name = "LibraryAuditWriteError";
  }
}

export function logLibraryWrite(entry: LibraryWriteEntry, now = Date.now()): void {
  const { sessionId, ...record } = entry;
  try {
    logEvent(sessionId, now, WORKFLOW_LIBRARY_WRITE_EVENT, record satisfies WorkflowLibraryWriteRecord);
  } catch (error) {
    throw new LibraryAuditWriteError(error);
  }
}
