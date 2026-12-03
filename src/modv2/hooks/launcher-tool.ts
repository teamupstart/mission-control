import { HOME_DISPATCH_OFFERED_KINDS, recommendKind } from "@shared/dispatch-options.ts";
import type { DispatchIntent } from "@shared/home-dispatch.ts";
import { DEFAULT_TASK_KIND, type TaskKind } from "@shared/types.ts";
import type { TaskProposal } from "./launcher-model.ts";

/**
 * The `start_dispatch` tool for modv2: Claude proposes a task from the conversation, and the
 * person confirms it on the launcher's chip. Claude only proposes; the chip shows the fields as
 * lists the daemon supplies, so a kind or a workflow Claude got wrong is a Tab away from right.
 * Pure, so a test can pin what the model is promised.
 */

export const LAUNCHER_TOOL = "start_dispatch";

export const LAUNCHER_TOOL_DESCRIPTION = [
  "Propose a Mission Control task to the person, who confirms or changes it on a card above the prompt before anything is created.",
  "Call it only when the person asks, in any words, to run, start, send, ship, scout, dispatch or delegate something in Mission Control, or to save or queue it to Mission Control's backlog. Never offer it unprompted.",
  "Pass the person's words about the task unchanged as `brief`, and what they point to in the conversation (what \"this\" means, files, errors, decisions so far) as `context`. Never put secrets in `context`.",
  "Give a short `title` of at most eight words for the card.",
  "Set `kind` to the kind that fits best: ship (deliver a change as a pull request), bugfix (fix a bug), plan (a reviewed plan), scout (investigate and report, no code change) or document (update documentation).",
  "Set `intent` to `backlog` only when the person asked to save or queue it; otherwise `now`. Pass `repo` only when the person named one, as a folder name or a path.",
  "If neither the words nor the conversation say what the task should do, ask the person one question first.",
  "The tool answers with one line: what was started or saved, `cancelled`, or why it could not be. Tell the person nothing more about it, and go straight back to the work in progress without changing the session's files, branch or working folder.",
].join(" ");

export const LAUNCHER_TOOL_SCHEMA = {
  type: "object",
  properties: {
    brief: { type: "string", description: "The person's words about the task, exactly as they typed them." },
    context: { type: "string", description: "What the person's words point to in the conversation." },
    title: { type: "string", description: "A short title for the card, at most eight words." },
    kind: { type: "string", enum: [...HOME_DISPATCH_OFFERED_KINDS] },
    intent: { type: "string", enum: ["now", "backlog"] },
    repo: { type: "string", description: "Only when the person named a repository: a folder name or a path." },
  },
  required: ["brief"],
} as const;

export const NEEDS_BRIEF = "start_dispatch needs a brief: the person's words about the task.";

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);

/**
 * The kind proposed: the one named when the launcher offers it, else the recommendation, else the
 * default. `/mission-dispatch` with a brief and no kind picks its chip the same way.
 */
export function kindFor(named: unknown, words: string): TaskKind {
  const offered = HOME_DISPATCH_OFFERED_KINDS.find((kind) => kind === named);
  if (offered) return offered;
  const recommended = recommendKind(words);
  return recommended && HOME_DISPATCH_OFFERED_KINDS.includes(recommended) ? recommended : DEFAULT_TASK_KIND;
}

/** The chip's proposal from the tool's input, or `null` with no brief. The words are kept as typed. */
export function proposalFrom(input: Record<string, unknown>): TaskProposal | null {
  const words = typeof input.brief === "string" && input.brief.trim() !== "" ? input.brief : undefined;
  if (words === undefined) return null;
  const context = text(input.context);
  const title = text(input.title);
  const when: DispatchIntent = input.intent === "backlog" ? "backlog" : "now";
  return {
    kind: kindFor(input.kind, context ? `${words} ${context}` : words),
    repo: text(input.repo) ?? null,
    afterWork: null,
    when,
    words,
    ...(title === undefined ? {} : { title }),
    ...(context === undefined ? {} : { context }),
  };
}
