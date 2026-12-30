import { deferredImperativeList, SUBMIT_WORK_HANDOFF, submitWorkContract, taskCompletionContract } from "@shared/task-completion.ts";

/**
 * Shared by fresh dispatch and assignment through withTaskKindContract. `submits`: the task's
 * workflow is handed the work with `submit_work`.
 */
export function bugfixTaskAppendix(submits = false): string {
  const boundary = taskCompletionContract("bugfix")!;
  const contract = submits ? submitWorkContract(boundary) : boundary;
  return [
    "## Bug fix task",
    "Follow this required bug-fix sequence before handing off:",
    ...contract.complete.map((requirement, index) => `${index + 1}. ${requirement}`),
    "",
    "How to execute each stage:",
    "- Investigation: conduct a deep root-cause investigation and reproduce the bug where practical before framing options for the operator. Trace the underlying code paths, state transitions, tests, and logs past surface symptoms to identify why it fails, clearly separating proven facts from remaining hypotheses or unknowns.",
    "- Framing options (questioning necessity): before proposing fix options via `request_input`, think through whether the bug is part of an unnecessary edge case, behavior, or feature that could be avoided, simplified, or removed altogether rather than patched. Do not add a knee-jerk \"delete the feature\" option on every bug; only propose removing, simplifying, or avoiding the behavior when the root cause and product context genuinely warrant it. When warranted, include that remove/simplify/avoid path as one of the discrete options with clear tradeoffs alongside targeted fix approaches.",
    "- Asking through `request_input`: keep `question` to the decision itself, put your investigation summary in `context` as markdown, provide discrete `options` with a clear `label`, a `detail` stating tradeoffs (benefits, risks, and scope), and `recommended: true` when one stands out, and set `meanwhile` to note that implementation is held. Never ask in ordinary prose or through a built-in question tool; if `request_input` is unavailable, report that limitation.",
    "- Waiting on an async receipt: if `request_input` returns a receipt rather than an answer, briefly state what is waiting on the operator's decision and end your turn so Mission Control can wake you when they answer.",
    "- Verification: include a reproduction or regression check demonstrating the repaired, simplified, or removed behavior where applicable.",
    "",
    "## Bug fix task completion handoff",
    `Once every required step above is complete, ${submits ? "submit the work" : "report the result"} and end this turn.`,
    `Before this handoff completes, do not ${deferredImperativeList(contract)}, even if the task request or repository instructions normally include those steps.`,
    submits ? SUBMIT_WORK_HANDOFF : "Mission Control owns what happens after this completion. Foreman will either start the task's selected workflow or send a later instruction for the direct pull-request path. Only an instruction delivered after this handoff, from Foreman or the workflow, starts commit, push, pull-request, and CI follow-through.",
  ].join("\n");
}
