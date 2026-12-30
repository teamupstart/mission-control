import type { V2PullRequestView } from "@shared/workflow-v2/details.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import type { V2SectionProps } from "./section.ts";

const STATE: Record<V2PullRequestView["state"], { label: string; tone: string }> = {
  open: { label: "Open", tone: "running" },
  merged: { label: "Merged", tone: "passed" },
  closed: { label: "Closed", tone: "stopped" },
};

/** The pull requests of this work, one per repository it changed. */
export function PullRequestsSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.pullRequests.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Pull requests">
      <h4>{details.pullRequests.length === 1 ? "Pull request" : "Pull requests"}</h4>
      <ul className="wf-v2-prs">
        {details.pullRequests.map((pr) => (
          <li key={pr.url}>
            <Tooltip label="Open it on GitHub">
              <a href={pr.url} target="_blank" rel="noreferrer">{repositoryOf(pr)} #{pr.number}</a>
            </Tooltip>{" "}
            <span className={`workflow-chip workflow-${STATE[pr.state].tone}`}>{STATE[pr.state].label}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** `owner/name`, as GitHub's own address says it. */
function repositoryOf(pr: V2PullRequestView): string {
  return new URL(pr.url).pathname.split("/").slice(1, 3).join("/");
}
