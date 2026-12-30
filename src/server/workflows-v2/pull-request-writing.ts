import type { Session } from "@shared/types.ts";
import type { PullRequestWritingRead, PullRequestWritingReadResult, WorkflowPullRequestPort } from "../workflow-engines/port.ts";
import { noteKeyFor } from "../registry.ts";
import { resolvePullRequestWriting } from "../skills/pull-request-policy.ts";
import type { V2Engine } from "./engine.ts";
import type { BindingRow, RunRow } from "./store.ts";
import { notesOf, openFindings } from "./view.ts";

// What a V2 session reads before it writes a pull request: how to write it, what the judges said,
// and the evidence. It is never refused, whatever its run is doing, and nothing about the branch or
// the files is checked (plan section 3.8).

export function createPullRequestWriting(engine: V2Engine): WorkflowPullRequestPort {
  return {
    read: async (session, input) => read(engine, session, input),
    createProblem: () => null,
    editProblem: async () => null,
  };
}

function read(engine: V2Engine, session: Session, input: PullRequestWritingRead): PullRequestWritingReadResult {
  const writing = currentWriting();
  const binding = engine.store.activeBindingFor(noteKeyFor(session));
  const run = binding && engine.store.latestRunOf(binding.id);
  const base = { repoSlot: input.repoSlot, writing };
  // Before its first round there is nothing to add to the writing rules.
  if (!binding || !run) return { ...base, workflow: false };
  const { evidence } = engine.deps;
  return {
    ...base,
    workflow: true,
    publicationRequirements: requirements(engine, binding, run),
    evidence: evidence.latest(run, run.round)
      .filter((item) => item.sha256 !== null && item.droppedReason === null && (item.repoSlot === null || item.repoSlot === input.repoSlot))
      .map((item) => ({
        kind: item.kind === "image" ? "image" as const : "text" as const, displayName: item.path, caption: item.caption, sha256: item.sha256!,
        inheritedFromRound: item.runId === run.id && item.round !== run.round ? item.round : null, availability: "retained" as const,
      })),
  };
}

/** Personal instructions that can't be read are no reason to refuse. The shipped ones are always there. */
function currentWriting(): PullRequestWritingReadResult["writing"] {
  try {
    return resolvePullRequestWriting();
  } catch {
    return resolvePullRequestWriting(false);
  }
}

/** What the description has to say, in the field the pull request skill already reads. */
function requirements(engine: V2Engine, binding: BindingRow, run: RunRow): string[] {
  const { store } = engine;
  const rows = store.resultsOf(run.id);
  const judged = rows.filter((row) => row.round === run.round && row.kind !== "step" && row.state === "done");
  const nameOf = (nodeId: string): string => run.members[nodeId]?.name ?? "A judge";
  const { name } = engine.named(run.workflowVersionId);
  const out: string[] = [];
  const passed = judged.filter((row) => row.outcome === "passed").map((row) => nameOf(row.nodeId));
  if (passed.length > 0) out.push(`Say who reviewed it: ${name}, round ${run.round}. These passed it: ${passed.join(", ")}.`);
  if (run.acceptedAt !== null) out.push("Say that the operator accepted the work before every judge had passed it.");
  if (run.result === "not_reviewed") out.push("Say that this work was not reviewed.");
  const open = openFindings(rows, nameOf);
  if (open.length > 0) {
    out.push(`List these findings as still open: ${open.map((finding) => `${finding.judge}: ${finding.title}`).join("; ")}.`);
  }
  // Skipped and switched-off judges, and what couldn't be copied.
  const repos = store.roundOf(run.id, run.round)?.copies.at(-1)?.repos ?? [];
  const notes = notesOf(run, rows.filter((row) => row.kind !== "step"), repos).filter((note) => !note.endsWith("still open."));
  if (notes.length > 0) out.push(`List these notes from the review: ${notes.join(" ")}`);
  return out;
}
