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

export function logLibraryWrite(entry: LibraryWriteEntry, now = Date.now()): void {
  const { sessionId, ...record } = entry;
  logEvent(sessionId, now, WORKFLOW_LIBRARY_WRITE_EVENT, record satisfies WorkflowLibraryWriteRecord);
}
