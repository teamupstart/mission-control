import { Check, Clock } from "lucide-react";
import { inspectorChipView, type InspectorChipView } from "@shared/inspector-chip.ts";
import type { PrState, Session } from "@shared/types.ts";
import type { WorkflowRunSummary } from "@shared/workflow.ts";
import { Icon } from "./Icon.tsx";
import { PrChecksStatus } from "./PrChecksStatus.tsx";
import { PrBranchUpdateStatus, prChipView, PrStateIcon } from "./session-bits.tsx";
import { Tooltip } from "./Tooltip.tsx";

const STATE_WORDS: Record<PrState, string> = { open: "Open", merged: "Merged", closed: "Closed" };

/**
 * The session as it stands for the repository a run reviews, so the board's own chip decisions
 * can read it. A run on an attached repository gets that repository's pull request and feedback;
 * every other run reviews the session's own checkout.
 */
export function workflowRunPrSession(run: Pick<WorkflowRunSummary, "repoRoot">, session: Session): Session {
  const attached = session.task?.repoPrs.find((repo) => !repo.primary && repo.repoRoot === run.repoRoot);
  if (!attached) return session;
  const url = attached.prUrl;
  const number = url?.match(/\/pull\/(\d+)/)?.[1];
  return {
    ...session,
    prUrl: url,
    prNumber: number ? Number(number) : null,
    prState: attached.prState === "merged" || attached.prState === "closed" ? attached.prState : "open",
    prChecks: attached.feedback?.prChecks ?? null,
    prCheckDetails: attached.feedback?.prCheckDetails ?? null,
    inspector: attached.feedback?.inspector ?? null,
  };
}

/** The board's chip carries the count or a mark; a card with room says it in words. */
function inspectorWords(view: InspectorChipView): string {
  switch (view.tone) {
    case "insp-failed":
      return "Review failed";
    case "insp-findings":
      return `${view.mark} ${view.mark === "1" ? "finding" : "findings"}`;
    case "insp-clean":
      return "Clean";
    case "insp-queued":
      return view.mark ? "Review pending" : "Queued";
  }
}

/** Counts only a whole check list: a truncated one would understate how many failed. */
function failingWords(session: Session): string {
  const details = session.prCheckDetails;
  const failed = details?.complete
    ? details.results.filter((result) => result.conclusion === "FAILURE" || result.conclusion === "ERROR").length
    : 0;
  return failed ? `CI failing · ${failed} ${failed === 1 ? "check" : "checks"}` : "CI failing";
}

/**
 * The pull request, CI and GitHub Inspector status of an Inbox workflow card: the board card's
 * marks and colours, each said in words. A failing CI result shows whenever the board would
 * raise its alarm; running and passing results, which the board leaves silent, show only while
 * the pull request is open.
 */
export function WorkflowRunPrStatus({ run, session }: {
  run: Pick<WorkflowRunSummary, "repoRoot">;
  session: Session;
}): React.JSX.Element {
  const shown = workflowRunPrSession(run, session);
  const pr = prChipView(shown);
  const inspector = inspectorChipView(shown.inspector);
  return (
    <div className="workflow-pr-status" role="group" aria-label="Pull request status">
      {!pr ? (
        <span className="pr-chip pr-none">
          <PrStateIcon state="open" />
          <span className="pr-num">No pull request yet</span>
        </span>
      ) : (
        <>
          <Tooltip label={pr.title}>
            <a className={`pr-chip ${pr.tone}`} href={pr.url} target="_blank" rel="noreferrer">
              <PrStateIcon state={pr.state} />
              <span className="pr-num">{pr.label} · {STATE_WORDS[pr.state]}</span>
            </a>
          </Tooltip>
          <PrBranchUpdateStatus session={session} url={pr.url} />
          {pr.failing ? (
            <PrChecksStatus key={pr.url} details={shown.prCheckDetails} url={pr.url} label={failingWords(shown)} />
          ) : pr.state === "open" && shown.prChecks === "pending" ? (
            <Tooltip label="CI checks are still running">
              <span className="pr-chip pr-ci-pending">
                <Icon icon={Clock} size="sm" />
                <span className="pr-num">CI running</span>
              </span>
            </Tooltip>
          ) : pr.state === "open" && shown.prChecks === "passing" ? (
            <Tooltip label="The reported CI checks are passing">
              <span className="pr-chip pr-ci-passing">
                <Icon icon={Check} size="sm" />
                <span className="pr-num">CI passing</span>
              </span>
            </Tooltip>
          ) : null}
        </>
      )}
      {inspector && shown.inspector && (
        <Tooltip label={inspector.title}>
          <a
            className={`insp-chip ${inspector.tone}${inspector.dry ? " insp-dry" : ""}`}
            href={shown.inspector.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`${inspectorWords(inspector)}. ${inspector.title}`}
          >
            <span className="insp-glyph" aria-hidden>⌕</span>
            <span className="insp-label">{inspectorWords(inspector)}</span>
          </a>
        </Tooltip>
      )}
    </div>
  );
}
