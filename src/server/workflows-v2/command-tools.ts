import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import {
  WORKFLOW_COMMAND_OUTPUT_LIMITS, formatCheckCommand, type WorkflowBinding, type WorkflowCommandOutputPage, type WorkflowRun,
} from "@shared/workflow.ts";
import { partsOf, slotOfNode } from "./command-rows.ts";
import type { V2Engine } from "./engine.ts";
import type { V2Files } from "./files.ts";
import type { CommandRunLedger } from "./library.ts";

// What the session's two Command tools need from a V2 run: `read_workflow_command_output` and
// `configure_workflow_command`. The tools themselves are the ones V1 has.

/** One page of a Command's stored output, or null when this run has no such output any more. */
export function commandOutput(engine: V2Engine, files: V2Files, input: {
  runId: string; attemptId: string; artifactId: string; cursor?: string | null; limit?: number;
}): WorkflowCommandOutputPage | null {
  const row = engine.store.results.get(input.attemptId);
  if (row?.runId !== input.runId || row.outputRef === null || row.outputRef !== input.artifactId) return null;
  const data = files.read(row.outputRef);
  const start = Number(input.cursor || 0);
  if (!data || !Number.isSafeInteger(start) || start < 0 || start > data.length) return null;
  const { readBytesMin, readBytesMax } = WORKFLOW_COMMAND_OUTPUT_LIMITS;
  let end = Math.min(data.length, start + Math.min(readBytesMax, Math.max(readBytesMin, input.limit ?? readBytesMax)));
  // Never in the middle of a character.
  while (end < data.length && end > start && (data[end]! & 0xc0) === 0x80) end -= 1;
  return {
    artifact: {
      id: row.outputRef, kind: "stdout", retainedBytes: data.length, observedBytes: data.length, droppedBytes: 0,
      sha256: row.outputRef, captureState: "complete", availability: "retained", unavailableReason: null,
    },
    text: data.subarray(start, end).toString("utf8"),
    nextCursor: end < data.length ? String(end) : null,
  };
}

export interface ConfigurableRun {
  runs: CommandRunLedger;
  run: Pick<WorkflowRun, "id" | "status" | "workflowVersionId" | "startedAt">;
  binding: Pick<WorkflowBinding, "sessionRepoRoot">;
}

/** A V2 run as `configureRepositoryCommand` reads one. */
export function configurableRun(engine: V2Engine, runId: string): ConfigurableRun | null {
  const { store } = engine;
  const run = store.runs.get(runId);
  const binding = run && store.bindings.get(run.bindingId);
  if (!run || !binding) return null;
  const { version } = engine.named(run.workflowVersionId);
  return {
    run: { id: run.id, status: v2RunIsOpen(run.state) ? "running" : "completed", workflowVersionId: run.workflowVersionId, startedAt: run.createdAt },
    binding: { sessionRepoRoot: engine.sessionOf(binding)?.repoRoot ?? engine.taskOf(binding)?.repoRoot ?? null },
    runs: {
      getWorkflowVersionById: () => version,
      listAttemptsForRun: () => store.resultsOf(run.id).map((row) => ({ nodeId: row.nodeId, state: row.state })),
      listEvents: () => store.eventsOf(run.id).map((event) => ({ kind: event.kind, payload: event.data })),
      appendEvent: (_runId, kind, payload, at) => {
        const { slot, command } = payload as { slot?: string; command?: string[] };
        const line = `the ${slot ?? "workflow"} Command to \`${formatCheckCommand(command ?? [])}\` for this repository`;
        store.event(binding.id, run.id, kind, kind === "workflow_command_configured" ? `You let the session set ${line}.` : `The session asks to set ${line}.`, at, payload);
      },
      /**
       * A run whose command this repository doesn't have says nothing about the work, so it stops
       * counting once another command is set, and counts again if the old one comes back.
       */
      forgiveCheckRuns: (_runId, slot, command) => {
        const counted = { forgiven: 0, restored: 0 };
        store.write(() => {
          for (const row of store.resultsOf(run.id)) {
            const { forgiven, ...parts } = partsOf(row);
            if (!version || !parts.misfit || slotOfNode(version.graph, row.nodeId) !== slot) continue;
            const same = JSON.stringify(parts.misfit) === JSON.stringify(command);
            if (same === !forgiven) continue;
            store.results.update(row.id, { parts: same ? parts : { ...parts, forgiven: true } });
            counted[same ? "restored" : "forgiven"] += 1;
          }
        });
        return counted;
      },
    },
  };
}
