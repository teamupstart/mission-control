import type { Finding, V2CommandPart } from "@shared/workflow-v2/details.ts";
import {
  WORKFLOW_COMMAND_INTERPRETERS, WORKFLOW_LIMITS, emptyWorkflowCommandView, formatCheckCommand,
  resolveWorkflowCommand, type WorkflowCheckSlot, type WorkflowCommandView, type WorkflowPolicy,
} from "@shared/workflow.ts";
import { formatBytes } from "@shared/format-bytes.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { commandCheckoutsOf, type CommandCheckout } from "../checkouts.ts";
import {
  OUTPUT_BYTES, OUTPUT_TAIL, keepOutput, lastBytes, partsOf, plainOutput, runsUsed, sentence, slotOfNode, tailOf, times, type CommandParts,
} from "../command-rows.ts";
import type { V2Files } from "../files.ts";
import { TailRing, getWorkflowPolicy, runCheck, runSupervisedCheck, type CheckExecutor, type CheckScheduler } from "../library.ts";
import type { V2Processes } from "../processes.ts";
import type { ResultRow, V2Store } from "../store.ts";
import type { MemberOutcome, RoundContext, StageMember } from "./member.ts";

// Every member of kind `command`. Most run a command line in the session's checkout and go by its
// exit code. CodeRabbit and Local Inspector read the round's copy instead, so each has its own file
// and is only started and cancelled here. Whatever happens, the row ends with an outcome.

export interface CommandCall {
  row: ResultRow;
  round: RoundContext;
  slot: WorkflowCheckSlot;
  view: WorkflowCommandView;
  signal: AbortSignal;
}
/** Null: Mission Control stopped it, so it has no outcome. */
export type RunSlot = (call: CommandCall) => Promise<MemberOutcome | null>;

export interface CommandDeps {
  store: V2Store;
  files: V2Files;
  processes: V2Processes;
  /** V1's own, so both engines share how many Commands run at once. */
  schedule: CheckScheduler;
  /** What the Library has for a slot. */
  command: (slot: WorkflowCheckSlot) => WorkflowCommandView | null;
  codeRabbit: RunSlot;
  inspector: RunSlot;
  policy?: () => Pick<WorkflowPolicy, "checksEnabled" | "repoAllowlist">;
  run?: typeof runSupervisedCheck;
  now?: () => number;
}

export function createCommand(deps: CommandDeps): StageMember & { settled(): Promise<void> } {
  const now = deps.now ?? Date.now;
  const calls = new Map<string, { stop: AbortController; done: Promise<void> }>();
  const runners: Record<(typeof WORKFLOW_COMMAND_INTERPRETERS)[WorkflowCheckSlot], RunSlot> = {
    exit_code: createExitCode(deps), coderabbit: deps.codeRabbit, inspector: deps.inspector,
  };

  const start = (row: ResultRow, round: RoundContext): void => {
    if (calls.has(row.id)) return;
    const stop = new AbortController();
    const done = perform(row, round, stop.signal)
      .catch((error: unknown): MemberOutcome | null => {
        // The daemon is stopping. The row stays as it is, and the Command starts again after it.
        if (error instanceof LiveRunDraining || stop.signal.aborted) return null;
        console.error("workflows v2: a Command could not be run", error);
        return { is: "skipped", note: `It couldn't run: ${error instanceof Error ? error.message : String(error)}` };
      })
      .then((outcome) => {
        calls.delete(row.id);
        try {
          if (outcome && !stop.signal.aborted) round.settle(row, outcome);
        } finally {
          // After its outcome, so a member that has just finished is never told as one that waits.
          round.atWork(row, false);
        }
      });
    calls.set(row.id, { stop, done });
  };

  async function perform(row: ResultRow, round: RoundContext, signal: AbortSignal): Promise<MemberOutcome | null> {
    const slot = slotOfNode(round.version.graph, row.nodeId);
    if (!slot) return { is: "skipped", note: "This Command isn't in the workflow any more." };
    deps.store.results.update(row.id, { state: "running", nextAt: null, updatedAt: now() });
    return runners[WORKFLOW_COMMAND_INTERPRETERS[slot]]({ row, round, slot, signal, view: deps.command(slot) ?? emptyWorkflowCommandView(slot) });
  }

  return {
    kind: "command",
    start,
    check(row, round) {
      // Running without a call of ours: the daemon was restarted in the middle of it.
      if (row.state === "running" || (row.state === "retry" && (row.nextAt ?? 0) <= now())) start(row, round);
    },
    async cancel(row) {
      const call = calls.get(row.id);
      call?.stop.abort();
      await call?.done;
    },
    async settled() {
      await Promise.all([...calls.values()].map((call) => call.done));
    },
  };
}

/** Whether a Command may run once more in this run, and how often it did. */
export function allowance(store: V2Store, { row, round, slot, view }: CommandCall): { granted: boolean; spent: number; limit: number } {
  const spent = runsUsed(store.resultsOf(row.runId), round.version.graph, slot, row);
  const limit = Math.max(WORKFLOW_LIMITS.commandMaxRunsMin, view.maxRuns);
  return { granted: spent < limit || partsOf(row).again === true, spent, limit };
}

export const usedUp = ({ spent, limit }: { spent: number; limit: number }): string =>
  `It already ran ${times(spent)} in this run, and ${limit === 1 ? "one run is" : `${limit} runs are`} allowed.`;

/** What one repository's run came to. `ask` is a card's reason. */
interface Ran {
  is: "passed" | "failed" | "skipped" | "ask";
  part: V2CommandPart;
  /** What it printed, and whether it got to print anything at all. */
  output: string;
  ran: boolean;
  finding?: Finding;
  misfit?: string[];
}

const BESIDE = "Something an earlier Command started was still running after two minutes of tries to end it, so this Command ran beside it.";

/** Test, lint and the others whose exit code is their answer. */
function createExitCode(deps: CommandDeps): RunSlot {
  const { store, processes } = deps;
  const turns = new Map<string, Promise<void>>();

  /** The Commands of one run share the session's folder, so they take turns. */
  async function inTurn<T>(runId: string, signal: AbortSignal, work: () => Promise<T | null>): Promise<T | null> {
    const before = turns.get(runId) ?? Promise.resolve();
    let release = (): void => {};
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const mineToo = before.then(() => mine);
    turns.set(runId, mineToo);
    try {
      await unlessStopped(before, signal);
      return signal.aborted ? null : await work();
    } finally {
      release();
      void mineToo.then(() => { if (turns.get(runId) === mineToo) turns.delete(runId); });
    }
  }

  async function runIn(checkout: CommandCheckout, call: CommandCall, grant: ReturnType<typeof allowance>, where: string): Promise<Ran | null> {
    const { row, slot, view, signal } = call;
    const { copy, cwd, repoRoot } = checkout;
    // Every repository asks for a slot of its own, so between two of them the Command waits.
    call.round.atWork(row, false);
    let output = "";
    let ran = false;
    let ms: number | null = null;
    let asked = false;
    let line = resolveWorkflowCommand(view, { cwd, repoRoot, checkoutSubpath: null })?.command ?? null;

    // V1 takes a checkout from its pool here. V2 runs in the session's own, which has everything installed.
    const execute: CheckExecutor = (request) => deps.schedule(async () => {
      call.round.atWork(row, true);
      line = request.command;
      for (let again = false; ; again = true) {
        const tail = new TailRing(OUTPUT_BYTES);
        const startedAt = performance.now();
        const { result, emptiness, supervisor } = await (deps.run ?? runSupervisedCheck)({
          signal, attemptId: row.id, command: request.command, leasePath: copy.root, workingSubpath: request.workingSubpath,
          timeoutMs: request.timeoutMs, capture: { push: (_kind, chunk) => tail.push(chunk) },
        }, { registry: processes });
        if (signal.aborted) throw signal.reason;
        ms = Math.round(performance.now() - startedAt);
        output = plainOutput(tail.read().text);
        if (result.kind === "unavailable") {
          return supervisor
            ? { ...result, note: `\`${request.command[0]}\` wasn't found in this repository or on this computer.` }
            : result;
        }
        ran ||= supervisor !== null && !(result.kind === "infrastructure" && result.reason.includes("could not be started"));
        if (result.kind !== "infrastructure" || result.commandTimeoutMs || again) return result;
        // Killed, or it couldn't start. That is tried once more before it counts.
        if (emptiness !== "empty") await unlessStopped(processes.gone(row.id), signal);
      }
    }, { attemptId: row.id, signal });

    const result = await runCheck({
      slot, command: view, policy: (deps.policy ?? getWorkflowPolicy)(), cwd, repoRoot, headSha: copy.commit || null,
      reserveRun: () => {
        asked = true;
        return { granted: grant.granted, spent: grant.spent };
      },
    }, { execute });
    if (signal.aborted) return null;

    const spent = asked && !grant.granted;
    const command = line ? plainOutput(formatCheckCommand(line)) : null;
    const shown = command ? `\`${short(command)}\`` : "It";
    const part = (outcome: V2CommandPart["outcome"], note: string | null, exitCode: number | null = null): V2CommandPart => ({
      repoSlot: copy.slot, repoName: copy.name, outcome, command, exitCode, ms, note,
    });
    const skipped = (note: string): Ran => ({ is: "skipped", part: part("skipped", note), output, ran });
    const failed = (title: string, detail: string, exitCode: number | null = null): Ran => ({
      is: "failed", part: part("failed", title, exitCode), output, ran, finding: { title: `${title}${where}`, detail },
    });

    switch (result.kind) {
      case "action_required":
        return { is: "ask", part: part("skipped", spent ? usedUp(grant) : result.reason), output, ran };
      case "infrastructure":
        return result.commandTimeoutMs
          ? failed(`${shown} didn't finish within ${lasting(result.commandTimeoutMs)}`,
            "It was stopped there. If it waits for something or never ends, fix that. If it only needs longer, say so in your summary.")
          : failed(`${shown} couldn't run to its end`, `It was tried twice. The last time: ${sentence(result.reason)}`);
      case "outcome": {
        const { outcome } = result;
        if (outcome.status === "passed") return { is: "passed", part: part("passed", null, 0), output, ran };
        if (outcome.status === "skipped") return skipped("No Command is set for this repository.");
        if (outcome.status !== "failed") return skipped(spent ? usedUp(grant) : outcome.note);
        const own = failed(`${shown} exited ${outcome.exitCode}`, "Fix what it reports.", outcome.exitCode);
        if (!outcome.misfitSignal || !outcome.command) return own;
        const misfit = outcome.command;
        const wrong = `This repository doesn't seem to have what the Command runs: ${outcome.misfitSignal}\nDon't add a build file or a script only to make this pass.`;
        const right = copy.slot === "repo-01"
          ? `If this repository does it some other way, call \`configure_workflow_command\` with runId "${row.runId}", slot "${slot}" and the right command, and then \`submit_work\` again. This run of the Command then doesn't count.`
          : "If that repository does it some other way, say so in your summary. The right command for it is set in Library > Commands.";
        return { ...own, misfit, finding: { ...own.finding!, detail: `${wrong} ${right}` } };
      }
      default:
        return skipped("It ended without a result.");
    }
  }

  return (call) => inTurn(call.row.runId, call.signal, async () => {
    const { row, round, signal } = call;
    const notes: string[] = [];
    if (await unlessStopped(processes.runGone(row), signal) === false) notes.push(BESIDE);
    const checkouts = await commandCheckoutsOf(round);
    // Asked once, so several repositories use one of the allowed runs together.
    const grant = allowance(store, call);
    const all: Ran[] = [];
    for (const checkout of checkouts) {
      // The row names one process, so what the repository before left running is ended first.
      if (all.length > 0 && await unlessStopped(processes.gone(row.id), signal) === false) notes.push(BESIDE);
      if (signal.aborted) return null;
      const one = await runIn(checkout, call, grant, checkouts.length > 1 ? ` in ${checkout.copy.name}` : "");
      if (!one) return null;
      all.push(one);
    }
    if (signal.aborted) return null;
    return finish(deps, call, all, notes);
  });
}

/** Write down what happened everywhere, and say what it comes to together. */
function finish({ store, files }: Pick<CommandDeps, "store" | "files">, { row, round }: CommandCall, all: readonly Ran[], notes: string[]): MemberOutcome {
  if (all.length === 0) return { is: "skipped", note: "There was no checkout to run it in." };
  const several = all.length > 1;
  const printed = all.filter((one) => one.output.trim());
  // Each repository gets the same share, so one that prints a lot can't push another's out.
  const share = Math.floor(OUTPUT_BYTES / Math.max(1, printed.length));
  const text = printed.map((one) => {
    if (!several) return lastBytes(one.output, share);
    const head = `== ${one.part.repoName}: ${short(one.part.command ?? "no command")}\n`;
    // Two for the line breaks after it.
    return `${head}${lastBytes(one.output.trimEnd(), share - Buffer.byteLength(head) - 2)}\n`;
  }).join("\n");
  const { outputRef, lost } = keepOutput(files, Buffer.from(text));
  notes.push(...lost);
  const failures = all.filter((one) => one.is === "failed");
  const passes = all.filter((one) => one.is === "passed");
  const asks = all.find((one) => one.is === "ask");
  const skips = all.filter((one) => one.is === "skipped");
  const name = round.run.members[row.nodeId]?.name ?? "The Command";
  if (failures.length + passes.length > 0) {
    notes.push(...skips.map((one) => `${name} didn't run in ${one.part.repoName}: ${one.part.note}`));
  }
  const misfit = failures.find((one) => one.misfit && one.part.repoSlot === "repo-01")?.misfit;
  const parts: CommandParts = {
    ...(all.some((one) => one.ran) ? { ran: true } : {}),
    ...(misfit && failures.length === 1 ? { misfit } : {}),
    repos: all.map((one) => one.part),
  };
  const shown = failures[0] ?? passes[0];
  store.results.update(row.id, { outputRef, exitCode: shown?.part.exitCode ?? null, parts, note: notes.join(" ") || null });

  if (failures.length > 0) {
    const findings = failures.map((one): Finding => {
      const output = tailOf(one.output).trim();
      const more = outputRef && one.output.length > OUTPUT_TAIL
        ? ` This is the end of it. \`read_workflow_command_output\` with runId "${row.runId}", attemptId "${row.id}" and artifactId "${outputRef}" has ${formatBytes(Buffer.byteLength(text))}.`
        : "";
      return { ...one.finding!, detail: `${one.finding!.detail}${more}`, ...(output ? { output } : {}) };
    });
    return { is: "failed", summary: `${failures.map((one) => one.finding!.title).join(". ")}.`, findings };
  }
  // What the other repositories said is kept in `parts`. The answer to the card runs them all again.
  if (asks) return { is: "ask", card: "command_cant_run", reason: `${asks.part.note}${several ? ` (${asks.part.repoName})` : ""}` };
  if (passes.length > 0) {
    return {
      is: "passed",
      summary: `${passes.map((one) => `\`${short(one.part.command ?? "")}\` passed${several ? ` in ${one.part.repoName}` : ""} after ${lasting(one.part.ms ?? 0)}`).join(". ")}.`,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }
  const why = [...new Set(skips.map((one) => one.part.note))];
  return { is: "skipped", note: [...notes, ...why].join(" ") };
}

/** A command line as part of a sentence. */
const short = (line: string): string => (line.length > 160 ? `${line.slice(0, 159)}…` : line).replace(/\s+/g, " ");

/** The result, or undefined as soon as Mission Control stops this. */
export async function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let stop = (): void => {};
  const stopped = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function lasting(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1_000));
  if (seconds < 120) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}
