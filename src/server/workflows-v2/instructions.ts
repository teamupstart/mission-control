import type { WorkflowVersion } from "@shared/workflow.ts";

// The short messages V2 types into a session besides the findings. Each starts with a line that
// only it has, so a message of ours is recognised as ours for good.

export interface ReminderInput {
  /** Something no other reminder has. */
  id: string;
  workflowName: string;
  version: WorkflowVersion | null;
  /** The round whose findings the session is working on, or null before the first round. */
  after: { runId: string; round: number } | null;
  /** Whether this session was told before how to attach evidence. */
  knowsHow: boolean;
}

export function reminderMessage(input: ReminderInput): string {
  const { after, workflowName } = input;
  const parts = [
    `[Mission Control reminder ${input.id}]`,
    after
      ? `You stopped, but you haven't submitted your changes for round ${after.round} of ${workflowName}. If they are done, check them and call submit_work now with a summary of what you did. If they aren't, finish them first. If you don't have the findings, call get_workflow_run with run id ${after.runId}.`
      : `You stopped, but you haven't submitted your work. ${workflowName} reviews it before it is done. If it is ready, call submit_work now with a summary of what you did. If it isn't, finish it first.`,
  ];
  if (!input.knowsHow) parts.push(howToAttach(input.version));
  parts.push("If you are waiting for something, say so with report_awaiting or report_blocker. If you stop again without a word, Mission Control submits the work as it is then.");
  return parts.join("\n\n");
}

/** What the judges look at, and how to show it to them. */
function howToAttach(version: WorkflowVersion | null): string {
  const judges = (version?.graph.nodes ?? []).flatMap((node) => (node.kind === "persona" ? [node.persona] : []));
  return [
    "Judges see your request, your summary, the diff and the evidence you attach. They can't run anything themselves.",
    ...(judges.length > 0 ? [[
      "These judges review it:",
      ...judges.map((judge) => `- ${judge.name}${judge.description ? `: ${judge.description.replaceAll("\n", " ").slice(0, 300)}` : ""}`),
    ].join("\n")] : []),
    "Attach evidence with submit_work: a screenshot or a file by its path, or a command with its output and exit code. Give each one a caption that says what it shows.",
  ].join("\n\n");
}

/** After a usage limit or an error. `id` is something no other message has. */
export const continueMessage = (id: string): string => [
  `[Mission Control continue ${id}]`,
  "Your last turn ended early because of a usage limit or an error. Go on where you left off. Check the state of your work first, so nothing is done twice.",
].join("\n\n");

/** Added to a message that is sent again because the first one may not have arrived. */
export const REPEATED = "(Mission Control may have sent you this before. If you already have it, ignore this copy.)";

/** The summary of a submission nobody wrote. */
export const NO_SUMMARY = "The session stopped without submitting, so Mission Control submitted the work as it was.";
