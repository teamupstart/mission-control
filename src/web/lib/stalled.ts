import type { SessionViewProps } from "../components/layouts/types.ts";
import type { Session } from "@shared/types.ts";
import type { Stall } from "@shared/stall.ts";
import { parkedMissingStep } from "./stall-actions.ts";

// Which sessions Idle's Stalled section draws and which stalls the inbox keeps are decided in
// `@shared/inbox/columns.ts`, beside the fleet ordering, so the daemon can reproduce the same
// Stuck rows. Re-exported here so web imports do not churn.
export {
  byStalledLongest,
  inboxStalls,
  NO_STALLED_DRAWN,
  NO_STALLED_SESSIONS,
  stalledSessions,
} from "@shared/inbox/columns.ts";

/** Only a session drawn under Stalled can show its facts or its Inbox link. */
export function stalledCardProps(view: SessionViewProps, drawn: ReadonlySet<string>, id: string) {
  if (!drawn.has(id)) return { stall: null };
  const key = view.workflowInboxLinks?.get(id);
  const open = view.onOpenInboxItem;
  return {
    stall: view.stalledById?.get(id) ?? null,
    onOpenWorkflowInbox: key && open ? () => open(key) : undefined,
  };
}

/** The board prints all the facts. The rail has room for the first. */
export function stalledFactRows(session: Session, stall: Stall) {
  const facts = stall.facts;
  const note = session.note?.brief || session.note?.lastAction || null;

  const rows: { label: string; value: string; detail?: string; tone?: "muted" | "warn" | "quote" }[] = [];
  if (facts?.kind === "unfinished-work") {
    if (facts.task) {
      const status = session.task?.id === facts.task.id ? session.task.status : undefined;
      rows.push({ label: "Task", value: facts.task.title, detail: status === "running" ? "in progress" : status });
    }
    if (facts.queueOpen > 0) {
      rows.push({ label: "Queue", value: facts.queueOpen === 1 ? "1 open item" : `${facts.queueOpen} open items` });
    }
  } else if (facts?.kind === "workflow-parked") {
    rows.push({
      label: "Waiting",
      value: facts.status === "waiting_for_new_head"
        ? `${facts.workflowName} round ${facts.round} needs a pushed head`
        : `${facts.workflowName} round ${facts.round} never reopened`,
    });
    const missing = facts.status === "waiting_for_new_head" && facts.unpushedCommits > 0
      ? `${facts.unpushedCommits} ${facts.unpushedCommits === 1 ? "commit" : "commits"} not pushed`
      : parkedMissingStep(facts);
    rows.push({ label: "Missing", value: missing, tone: "warn" });
  } else {
    // A stall from a daemon that predates facts: its sentence is all there is to say.
    rows.push({ label: "Why", value: stall.reason });
  }
  rows.push({ label: "Last", value: session.activity ?? "No activity reported", tone: "muted" });
  if (note) rows.push({ label: "Foreman", value: note, tone: "quote" });

  return rows;
}
