import type { Finding, V2CommandPart } from "@shared/workflow-v2/details.ts";
import {
  CODERABBIT_SEVERITIES, DEFAULT_CODERABBIT_COMMAND, checkBlockedReason, codeRabbitBlockingCount, codeRabbitReviewArgv,
  codeRabbitUnverifiedWarning, effectiveWorkflowCommandTimeoutMs, formatCheckCommand, type CodeRabbitSeverity, type WorkflowPolicy,
} from "@shared/workflow.ts";
import { commandCheckoutsOf, type CommandCheckout } from "../checkouts.ts";
import { OUTPUT_BYTES, keepOutput, plainOutput, sentence, type CommandParts } from "../command-rows.ts";
import type { V2Files } from "../files.ts";
import {
  CodeRabbitResultParser, captureCodeRabbitConfig, getWorkflowPolicy, probeCodeRabbit, resolveReviewComparison,
  reviewChangedPaths, runSupervisedCheck, type CodeRabbitFinding,
} from "../library.ts";
import type { V2Processes } from "../processes.ts";
import type { ReviewCheckouts } from "../review-checkouts.ts";
import type { V2Store } from "../store.ts";
import { allowance, unlessStopped, usedUp, type CommandCall, type RunSlot } from "./command.ts";

// CodeRabbit's tool, on a checkout of the round's copy. It reviews on its maker's side, so it takes
// none of the slots Commands share. Anything that ends without a review is a skip with a note,
// whatever the Command's settings say: a run never waits for a company's service.

export interface CodeRabbitDeps {
  store: V2Store;
  files: V2Files;
  processes: V2Processes;
  checkouts: ReviewCheckouts;
  probe?: typeof probeCodeRabbit;
  run?: typeof runSupervisedCheck;
  policy?: () => Pick<WorkflowPolicy, "checksEnabled" | "repoAllowlist">;
}

interface Reviewed {
  part: V2CommandPart;
  findings: CodeRabbitFinding[];
  severity: CodeRabbitSeverity;
  /** What to know about a review that did happen. */
  note?: string;
  ran: boolean;
}

export function createCodeRabbit(deps: CodeRabbitDeps): RunSlot {
  const { store, files, processes } = deps;

  async function review(checkout: CommandCheckout, call: CommandCall, grant: ReturnType<typeof allowance>): Promise<Reviewed | null> {
    const { view, signal, row, round } = call;
    const { copy, cwd, repoRoot } = checkout;
    let ms: number | null = null;
    let ran = false;
    let line: string | null = null;
    const tuning = view.overrides.find((rule) => rule.repoRoot === repoRoot)?.review ?? { kind: "coderabbit", baseRef: null, severity: "major" as const };
    const reviewed = (outcome: V2CommandPart["outcome"], note: string | null, over: Partial<Reviewed> = {}, exitCode: number | null = null): Reviewed => ({
      part: { repoSlot: copy.slot, repoName: copy.name, outcome, command: line, exitCode, ms, note },
      findings: [], severity: tuning.severity, ran, ...over,
    });
    const skipped = (note: string): Reviewed => reviewed("skipped", note);

    const config = captureCodeRabbitConfig(copy.root);
    if (!config.enabled) return skipped(`${config.diagnostic}.`);
    const blocked = checkBlockedReason((deps.policy ?? getWorkflowPolicy)(), cwd, repoRoot);
    if (blocked) return skipped(blocked);
    if (!grant.granted) return skipped(usedUp(grant));
    if (!copy.commit) return skipped("The work couldn't be copied for it.");
    // A stacked task's work starts at its parent's branch, whatever the Library says.
    const compared = tuning.baseRef && !round.task?.stackBaseBranch
      ? await resolveReviewComparison({ repoRoot: copy.root, headSha: copy.commit }, tuning.baseRef) : null;
    if (compared?.error) return skipped(`${compared.error}.`);
    const base = compared?.mergeBase ?? copy.base;
    if (!base) return skipped("There is no earlier commit to compare the work with.");

    const ready = await (deps.probe ?? probeCodeRabbit)();
    if (signal.aborted) return null;
    if (!("command" in ready) || ready.error) return skipped(`${ready.error ?? "Its tool isn't available"}.`);
    const { command, env } = ready;
    const paths = await reviewChangedPaths(copy.root, base, copy.commit);

    return deps.checkouts.with(row.id, copy, () => processes.recorded(row.id), async (root) => {
      if (signal.aborted) return null;
      const argv = codeRabbitReviewArgv(tuning.command ?? view.defaultCommand ?? DEFAULT_CODERABBIT_COMMAND, tuning.severity, base);
      line = formatCheckCommand(argv);
      const parser = new CodeRabbitResultParser(row.id, tuning.severity, paths);
      const startedAt = performance.now();
      const { result, emptiness } = await (deps.run ?? runSupervisedCheck)({
        signal, attemptId: row.id, command: [command, ...argv.slice(1)], leasePath: root, workingSubpath: "",
        timeoutMs: effectiveWorkflowCommandTimeoutMs(view),
        capture: { push: (kind, chunk) => { if (kind === "stdout") parser.push(chunk); } },
      }, { registry: processes, env });
      if (signal.aborted) return null;
      ms = Math.round(performance.now() - startedAt);
      // Its checkout is removed next, unless something of it may still be writing there.
      if (emptiness !== "empty") await unlessStopped(processes.gone(row.id), signal);
      if (result.kind === "infrastructure") return skipped(`It didn't finish: ${sentence(result.reason)}`);
      if (result.kind !== "exited") return skipped("It didn't answer.");

      const answer = parser.finish(result.exitCode, paths.allowed.length === 0);
      ran = !answer.retryableConnection;
      if (answer.status === "incomplete") return skipped(`${answer.diagnostic}.`);
      if (answer.status === "skipped") return skipped("There was nothing to review.");
      const findings = answer.body.toString("utf8").split("\n").filter(Boolean)
        .map((entry) => JSON.parse(entry) as CodeRabbitFinding | { type: "unverified_finding" })
        .filter((entry): entry is CodeRabbitFinding => entry.type === "finding");
      const blocking = codeRabbitBlockingCount(answer.counts, tuning.severity);
      if (result.exitCode === 2 && blocking === 0 && !answer.unverified) return skipped("It said that the work has problems, but named none of them.");
      const note = answer.unverified ? `${codeRabbitUnverifiedWarning(answer.unverified, findings.length)}.` : undefined;
      return reviewed(blocking > 0 ? "failed" : "passed", null, { findings, ...(note ? { note } : {}) }, result.exitCode);
    });
  }

  return async (call) => {
    const { row, signal } = call;
    await unlessStopped(processes.runGone(row), signal);
    const checkouts = await commandCheckoutsOf(call.round);
    const grant = allowance(store, call);
    const all: Reviewed[] = [];
    for (const checkout of checkouts) {
      if (signal.aborted) return null;
      const one = await review(checkout, call, grant).catch((error: unknown): Reviewed | null => {
        if (signal.aborted) return null;
        return {
          part: {
            repoSlot: checkout.copy.slot, repoName: checkout.copy.name, outcome: "skipped", command: null, exitCode: null, ms: null,
            note: `It couldn't run: ${error instanceof Error ? error.message : String(error)}`,
          },
          findings: [], severity: "major", ran: false,
        };
      });
      if (!one) return null;
      all.push(one);
    }
    if (signal.aborted) return null;
    if (all.length === 0) return { is: "skipped", note: "There was nothing to review." };

    const several = all.length > 1;
    const text = all.flatMap(({ part, findings }) => findings.map((finding) => plainOutput(
      `[${finding.severity}] ${several ? `${part.repoSlot}/` : ""}${where(finding)}\n${body(finding)}\n`,
    ))).join("\n");
    const parts: CommandParts = { ...(all.some((one) => one.ran) ? { ran: true } : {}), repos: all.map((one) => one.part) };
    const { outputRef, lost } = keepOutput(files, Buffer.from(text).subarray(0, OUTPUT_BYTES));
    store.results.update(row.id, {
      parts, outputRef,
      exitCode: all.find((one) => one.part.outcome === "failed")?.part.exitCode ?? all.find((one) => one.part.exitCode !== null)?.part.exitCode ?? null,
    });

    const serious = all.flatMap(({ part, findings, severity }) => findings.filter((finding) => counts(finding, severity)).map((finding): Finding => ({
      title: plainOutput(title(finding)), detail: plainOutput(body(finding)),
      ...(finding.displayPath ? { path: several ? `${part.repoSlot}/${finding.displayPath}` : finding.displayPath } : {}),
      ...(finding.startLine ? { line: finding.startLine } : {}),
    })));
    const total = all.reduce((sum, one) => sum + one.findings.length, 0);
    const smaller = total - serious.length;
    const less = smaller > 0 ? ` ${smaller} smaller ${smaller === 1 ? "one is" : "ones are"} in its output.` : "";
    const looked = all.some((one) => one.part.outcome !== "skipped");
    const notes = [
      ...lost,
      ...all.flatMap((one) => (one.note ? [one.note] : [])),
      ...(looked ? all.filter((one) => one.part.outcome === "skipped").map((one) => `CodeRabbit didn't review ${one.part.repoName}: ${one.part.note}`) : []),
    ].join(" ");
    if (serious.length > 0) {
      if (notes) store.results.update(row.id, { note: notes });
      return { is: "failed", summary: `CodeRabbit found ${serious.length} ${serious.length === 1 ? "problem" : "problems"} to fix.${less}`, findings: serious };
    }
    if (looked) return { is: "passed", summary: `CodeRabbit found nothing it wants fixed.${less}`, ...(notes ? { note: notes } : {}) };
    return { is: "skipped", note: [...new Set(all.map((one) => one.part.note))].join(" ") };
  };
}

const counts = (finding: CodeRabbitFinding, threshold: CodeRabbitSeverity): boolean =>
  finding.severity !== "none" && CODERABBIT_SEVERITIES.indexOf(finding.severity) <= CODERABBIT_SEVERITIES.indexOf(threshold);
const title = (finding: CodeRabbitFinding): string =>
  (finding.title ?? finding.comment ?? finding.codegenInstructions ?? "Finding").replace(/\s+/g, " ").trim().slice(0, 200);
const body = (finding: CodeRabbitFinding): string =>
  [finding.title, finding.comment, finding.codegenInstructions].filter(Boolean).join("\n\n");
const where = (finding: CodeRabbitFinding): string =>
  `${finding.displayPath ?? "a file outside the repository"}${finding.startLine ? `:${finding.startLine}` : ""}`;
