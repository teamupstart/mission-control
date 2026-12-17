import { deferredImperativeList, taskCompletionContract } from "@shared/task-completion.ts";

/** Shared by fresh dispatch and assignment through withTaskKindContract. */
export function bugfixTaskAppendix(): string {
  const contract = taskCompletionContract("bugfix")!;
  return [
    "## Bug fix task",
    "Follow this required bug-fix sequence before handing off:",
    ...contract.complete.map((requirement, index) => `${index + 1}. ${requirement}`),
    "",
    "How to execute each stage:",
    "- Investigation: reproduce the failure where practical, or inspect relevant code paths, state, tests, and logs, separating proven facts from hypotheses.",
    "- Asking through `request_input`: keep `question` to the decision itself, put your investigation summary in `context` as markdown, provide discrete `options` with a clear `label`, a `detail` stating tradeoffs (benefits, risks, and scope), and `recommended: true` when one stands out, and set `meanwhile` to note that implementation is held. Never ask in ordinary prose or through a built-in question tool; if `request_input` is unavailable, report that limitation.",
    "- Waiting on an async receipt: if `request_input` returns a receipt rather than an answer, briefly state what is waiting on the operator's decision and end your turn so Mission Control can wake you when they answer.",
    "- Verification: include a reproduction or regression check demonstrating the repaired behavior where applicable.",
    "",
    "## Bug fix task completion handoff",
    "Once every required step above is complete, report the result and end this turn.",
    `Before this handoff completes, do not ${deferredImperativeList(contract)}, even if the task request or repository instructions normally include those steps.`,
    "Mission Control owns what happens after this completion. Foreman will either start the task's selected workflow or send a later instruction for the direct pull-request path. Only an instruction delivered after this handoff, from Foreman or the workflow, starts commit, push, pull-request, and CI follow-through.",
  ].join("\n");
}
