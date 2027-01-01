import type { SessionActionSnapshot, WorkflowVersion } from "@shared/workflow.ts";
import { pullRequestPolicyContract, pullRequestWritingPublication } from "../skills/pull-request-policy.ts";

// What V2 tells a session besides the findings: at launch, when it stops, and for each step. Every
// message has a line that only it has, so a message of ours is recognised as ours for good.

/** The heading a launch prompt has when its session was told how V2 takes its work. */
export const LAUNCH_HEADING = "## How this work is reviewed";

/** Added to the prompt of a task with a V2 workflow. `localPlan` is one whose plan stays out of Git. */
export function launchInstructions(workflowName: string, version: WorkflowVersion | null, localPlan = false): string {
  return [
    LAUNCH_HEADING,
    `The workflow ${workflowName} reviews this work before it is done. When the work is finished and you have checked it, call the Mission Control \`submit_work\` tool with a summary of what you did, and then end your turn. The result comes to you as a message. If judges want changes, make them and call \`submit_work\` again.`,
    howToAttach(version),
    "Keep evidence to what shows that the work is right: the last run of a focused test, or a screenshot of what changed. Never commit evidence files.",
    localPlan
      ? "The judges get the saved plan's Markdown from Mission Control, so you don't attach it. Every round gets the revision that is saved when it starts. Don't change or commit anything in the repository: the plan is published by itself once an approved revision has passed."
      : "You may commit. Don't push, and don't open or update a pull request, until a message from Mission Control asks you to.",
  ].join("\n\n");
}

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
    "Attach evidence with submit_work, in its `evidence` list: a screenshot or a file by its path, or a command with its output and exit code. Give each one a caption that says what it shows. Results you only describe in the summary don't count as evidence, so if you ran tests, attach their last run the first time you submit.",
  ].join("\n\n");
}

export interface StepRepo {
  slot: string;
  name: string;
  root: string;
  branch: string | null;
  /** Which branch its pull request goes to, and what else its stack needs. Null for the default. */
  base: string | null;
}

export interface StepMessageInput {
  id: string;
  workflowName: string;
  action: Pick<SessionActionSnapshot, "name" | "promptMarkdown" | "completion">;
  /** The line that runs the step's skill, or null when it has none or it can't be used. */
  skillCommand: string | null;
  /** The repositories the work changed. */
  repos: readonly StepRepo[];
  /** The operator wants sessions to follow a pull request's checks. */
  followCi: boolean;
  /** Judges look at the work again after this step. */
  judgesFollow: boolean;
}

/** One step, for every repository at once. The step's own words are never changed or cut. */
export function stepMessage(input: StepMessageInput): string {
  const { action, repos } = input;
  const opens = action.completion.kind === "pull_request";
  const commits = opens || action.completion.kind === "repo_commit";
  return [
    // A skill only runs when its command comes first.
    ...(input.skillCommand ? [input.skillCommand] : []),
    `[Mission Control step ${input.id}]\n${input.workflowName} asks you for its next step: ${action.name}. Do it now.`,
    ...(commits ? [opens
      ? "You may commit this work, push its branch, and open or update its pull request without asking. Don't merge anything, and leave other repositories alone."
      : "You may commit this work without asking. Don't push it."] : []),
    ...(repos.length > 0 && commits ? [`${repos.length === 1 ? "The repository" : "The repositories"} you changed:\n${repos.map(place).join("\n")}`] : []),
    ...(opens ? [
      pullRequestPolicyContract(),
      ...repos.map((repo) => [
        repos.length > 1 ? `For ${repo.slot} (${repo.name}):` : "", pullRequestWritingPublication(repo.slot),
        `Pass repoSlot ${repo.slot} to get_pull_request_policy before creation.`, repo.base ?? "",
      ].filter(Boolean).join("\n")),
      "List every note that get_pull_request_writing returns under publicationRequirements in the description.",
      ...(input.followCi ? [FOLLOW_CI] : []),
    ] : []),
    action.promptMarkdown.trim(),
    ...(input.judgesFollow ? ["Judges look at the work again after this step. Attach what they should see with submit_work before you end your turn."] : []),
    opens ? `When ${repos.length > 1 ? "every repository above has an open pull request" : "the pull request is open"}, end your turn. Mission Control looks for ${repos.length > 1 ? "them" : "it"} on GitHub.`
      : commits ? "This step is done when there is a new commit. Make it, then end your turn."
      : "When you are done, end your turn.",
  ].join("\n\n");
}

const place = (repo: StepRepo): string =>
  `- ${repo.slot}: ${repo.name}, ${repo.branch ? `branch ${repo.branch}` : "on no branch, so make one first"}, in ${repo.root}`;

const FOLLOW_CI = [
  "## Follow the checks",
  "The operator wants you to follow each pull request's checks before you end your turn. Wait for them, and read the log of one that fails. Fix what this work caused: run the tests for that failure, commit and push, then check the new head again.",
  "Stop when the checks pass, or when something outside this work holds them up. Say which it was. Don't merge, don't switch checks off, and don't change CI itself. Review comments aren't part of this.",
].join("\n");

/** The session stopped before the step was done. */
export function stepReminder(input: { id: string; action: StepMessageInput["action"]; missing: readonly StepRepo[] }): string {
  const { action, missing } = input;
  const what = action.completion.kind === "pull_request"
    ? missing.length === 0 ? "Its pull request was open before you were asked, so your last changes may not be in it. Push them and update it now." : `Mission Control found no open pull request for:\n${missing.map(place).join("\n")}\n\nPush the branch and open it now. If it is open already, check that it was opened from that branch.`
    : "Mission Control found no new commit. Commit the work now.";
  return [
    `[Mission Control step reminder ${input.id}]\nYou stopped, but the step ${action.name} isn't done yet. ${what}`,
    "If you can't, say why and end your turn. If you are waiting for something, say so with report_awaiting or report_blocker.",
  ].join("\n\n");
}

/** The same step once more, after its run has finished. */
export const askedAgain = (text: string, id: string): string =>
  text.replace(/\[Mission Control step [^\]\n]*\]/, `[Mission Control step ${id}]\nNo pull request appeared the last time, so the operator asks you again.`);

/** After a usage limit or an error. `id` is something no other message has. */
export const continueMessage = (id: string): string => [
  `[Mission Control continue ${id}]`,
  "Your last turn ended early because of a usage limit or an error. Go on where you left off. Check the state of your work first, so nothing is done twice.",
].join("\n\n");

/** Added to a message that is sent again because the first one may not have arrived. */
export const REPEATED = "(Mission Control may have sent you this before. If you already have it, ignore this copy.)";

/** The summary of a submission nobody wrote. */
export const NO_SUMMARY = "The session stopped without submitting, so Mission Control submitted the work as it was.";
