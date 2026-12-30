import type { Finding, V2CommandPart } from "@shared/workflow-v2/details.ts";
import { LOCAL_INSPECTOR_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { InspectorConfig } from "@shared/protocol.ts";
import {
  DEFAULT_LOCAL_INSPECTOR_SEVERITY, InspectorVerdictSchema, type InspectorVerdict, type LocalInspectorFinding,
} from "@shared/inspector-review.ts";
import type { LlmRunner } from "@shared/llm.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { checkBlockedReason, type WorkflowPolicy } from "@shared/workflow.ts";
import { featureEnabled } from "../../feature-flags/index.ts";
import { BRIEF_PATHS, MAX_BRIEF_BYTES } from "../../inspector/brief.ts";
import { getInspectorConfig, liveInspectorExecution } from "../../inspector/config.ts";
import { buildDirectReviewPrompt } from "../../inspector/prompt.ts";
import { resolveMaxDiffBytes } from "../../inspector/review-core.ts";
import { SEVERITY_RANK, planLocalReview } from "../../inspector/verdict.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { parseModelReply } from "../../llm/structured.ts";
import { boundedSection } from "../../review/prompt.ts";
import { readStandardsFromGitTree } from "../../standards.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";
import { commandCheckoutsOf, type CommandCheckout } from "../checkouts.ts";
import { OUTPUT_BYTES, keepOutput, partsOf, type CommandParts } from "../command-rows.ts";
import { copiedFile } from "../copy.ts";
import { splitPatch } from "../diff-text.ts";
import type { V2Files } from "../files.ts";
import { getWorkflowPolicy } from "../library.ts";
import { askModel, opensFiles, readGrant, tryLater, type AskDeps, type Execution, type Question } from "./ask-model.ts";
import { allowance, usedUp, type CommandCall, type RunSlot } from "./command.ts";

// Inspector's review of the round's copy, as one model call that is retried like a judge's. V1's
// call reads the repository through a tool of its own. This one gets the diff, and may open files
// when it runs on Claude. It is never the reason a run waits: what stops it is a skip with a note.

export interface LocalInspectorDeps extends AskDeps {
  files: V2Files;
  config?: () => InspectorConfig;
  previewOn?: () => boolean;
  execution?: (config: InspectorConfig) => Promise<Execution>;
  policy?: () => Pick<WorkflowPolicy, "repoAllowlist">;
}

const STANDARDS_CHARS = 50_000;
/** Together they stay below what the prompt keeps of a goal. */
const REQUEST_CHARS = 5_500;
const SUMMARY_CHARS = 2_000;
const NAME = "Local Inspector";

export function createLocalInspector(deps: LocalInspectorDeps): RunSlot {
  const { store, files } = deps;
  const now = deps.now ?? Date.now;

  async function execute(call: CommandCall): ReturnType<RunSlot> {
    const { row, round, view, signal } = call;
    const config = (deps.config ?? getInspectorConfig)();
    if (!(deps.previewOn ?? (() => featureEnabled(LOCAL_INSPECTOR_FLAG_ID)))()) return { is: "skipped", note: "Its preview is off." };
    if (!config.enabled) return { is: "skipped", note: "Inspector is off." };
    if (!config.localReview) return { is: "skipped", note: "Local review is off in Inspector's settings." };

    const all = await commandCheckoutsOf(round);
    const policy = (deps.policy ?? getWorkflowPolicy)();
    // It reads and never runs anything, so the switch for Commands doesn't stop it.
    const trusted = all.filter(({ cwd, repoRoot }) => checkBlockedReason({ ...policy, checksEnabled: true }, cwd, repoRoot) === null);
    const readable = trusted.filter(({ copy }) => copy.commit);
    const left = all.filter((checkout) => !readable.includes(checkout));
    const why = (checkout: CommandCheckout): string => trusted.includes(checkout)
      ? "The work couldn't be copied for it." : "This repository isn't on the workflow allowlist, so it may not read it.";
    if (readable.length === 0) return { is: "skipped", note: left[0] ? why(left[0]) : "There was nothing to review." };
    const grant = allowance(store, call);
    if (!grant.granted) return { is: "skipped", note: usedUp(grant) };

    const previous = store.resultsOf(round.run.id)
      .filter((other) => other.nodeId === row.nodeId && other.round < row.round).map((other) => partsOf(other).open)
      .filter((open) => open !== undefined).at(-1) ?? [];
    const several = all.length > 1;
    const named = (checkout: CommandCheckout, path: string): string => (several ? `${checkout.copy.slot}/${path}` : path);
    const changed = readable.flatMap((checkout) =>
      checkout.copy.files.filter((file) => approvedPath(file.path)).map((file) => named(checkout, file.path)));
    if (changed.length === 0 && previous.length === 0) return { is: "skipped", note: "There was nothing to review." };

    const severity = view.inspectorSeverity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY;
    const serious = (finding: Pick<LocalInspectorFinding, "severity">): boolean => SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[severity];
    let prompted: ReadonlySet<string> = new Set();
    const execution = await (deps.execution ?? executionOf)(config);
    if (signal.aborted) return null;
    const asked = await askModel<InspectorVerdict>(deps, {
      row, round, signal, name: NAME, judgeKey: "inspector", execution,
      gather: async (runner, halved, model) => {
        const question = await gather(call, readable, named, previous, changed, runner, halved, model);
        prompted = question.prompted;
        return question;
      },
      read: (raw) => parseModelReply(raw, InspectorVerdictSchema),
      verdict: (answer) => (answer.findings.some(serious) ? "fail" : "pass"),
    });
    if (!asked || "outcome" in asked) return asked?.outcome ?? null;

    const plan = planLocalReview({ verdict: asked.answer, changedPaths: new Set(changed), previous, prompted, blockingSeverity: severity });
    const blocking = plan.findings.filter(serious);
    const smaller = plan.findings.filter((finding) => !serious(finding));
    const text = plan.findings.map((finding) =>
      `[${finding.severity}] ${finding.path}${finding.line ? `:${finding.line}` : ""}\n${finding.title}\n\n${finding.body}\n`).join("\n");
    const outcome = blocking.length > 0 ? "failed" : "passed";
    const parts: CommandParts = {
      ran: true, open: plan.findings,
      repos: all.map(({ copy }, index): V2CommandPart => {
        const read = readable.includes(all[index]!);
        const here = several ? blocking.some((finding) => finding.path.startsWith(`${copy.slot}/`)) : blocking.length > 0;
        return {
          repoSlot: copy.slot, repoName: copy.name, outcome: read ? here ? "failed" : "passed" : "skipped",
          command: null, exitCode: null, ms: null, note: read ? null : why(all[index]!),
        };
      }),
    };
    const { outputRef, lost } = keepOutput(files, Buffer.from(text).subarray(0, OUTPUT_BYTES));
    const notes = [...asked.notes, ...lost, ...left.map((checkout) => `${NAME} didn't review ${checkout.copy.name}: ${why(checkout)}`)].join(" ");
    store.results.update(row.id, { parts, note: notes || null, outputRef });
    const summary = [
      plan.summary,
      smaller.length > 0 ? `Smaller findings that don't hold the work back: ${smaller.slice(0, 8).map((finding) => finding.title).join("; ")}${smaller.length > 8 ? `; and ${smaller.length - 8} more` : ""}.` : "",
    ].filter(Boolean).join(" ");
    if (outcome === "passed") return { is: "passed", summary: summary || "It found nothing to fix.", ...(notes ? { note: notes } : {}) };
    return {
      is: "failed",
      summary: summary || `It found ${blocking.length} ${blocking.length === 1 ? "problem" : "problems"} to fix.`,
      findings: blocking.map((finding): Finding => ({
        title: finding.title, detail: finding.body, path: finding.path, ...(finding.line ? { line: finding.line } : {}),
      })),
    };
  }

  async function gather(
    { round, row }: CommandCall, checkouts: readonly CommandCheckout[], named: (checkout: CommandCheckout, path: string) => string,
    open: readonly LocalInspectorFinding[], changedPaths: readonly string[], runner: LlmRunner, halved: number, model: string,
  ): Promise<Question & { prompted: ReadonlySet<string> }> {
    const opens = opensFiles(runner);
    const several = named(checkouts[0]!, "") !== "";
    let room = Math.floor(resolveMaxDiffBytes(model) / 2 ** halved);
    let words = Math.floor(STANDARDS_CHARS / 2 ** halved);
    const diff: string[] = [];
    const leftOut: string[] = [];
    const briefs: string[] = [];
    const standards: string[] = [];
    for (const checkout of checkouts) {
      const { copy } = checkout;
      const patch = files.read(copy.diffSha)?.toString("utf8") ?? "";
      const patches = splitPatch(patch, copy.files.filter((file) => approvedPath(file.path))).files;
      const shown = new Set<string>();
      if (several) diff.push(`# ${copy.slot}: ${copy.name}. Name its files as ${copy.slot}/<path>.\n`);
      for (const file of patches) {
        const text = scrubSecrets(file.text);
        const size = Buffer.byteLength(text);
        if (size > room) continue;
        room -= size;
        diff.push(text);
        shown.add(file.path);
      }
      leftOut.push(...copy.files.filter((file) => approvedPath(file.path) && !shown.has(file.path)).map((file) => named(checkout, file.path)));

      for (const path of BRIEF_PATHS) {
        const brief = (await copiedFile(copy, path, MAX_BRIEF_BYTES))?.trim();
        if (!brief) continue;
        briefs.push(several ? `### For ${copy.slot} (${copy.name})\n${brief}` : brief);
        break;
      }
      const { docs } = await readStandardsFromGitTree(copy.root, copy.commit, copy.files.map((file) => file.path)).catch(() => ({ docs: [] }));
      for (const doc of docs) {
        const text = `### ${named(checkout, doc.path)}\n${doc.text}\n`;
        if (text.length > words) continue;
        words -= text.length;
        standards.push(text);
      }
    }
    const feedback = round.run.members[row.nodeId]?.feedback;
    const { prompt, prompted } = buildDirectReviewPrompt({
      goal: [
        boundedSection(round.round.requestText, REQUEST_CHARS),
        `What the session says it did:\n${boundedSection(round.round.summary || "(no summary)", SUMMARY_CHARS)}`,
      ].join("\n\n"),
      diff: diff.join(""), changedPaths, open, round: round.round.round, leftOut,
      brief: briefs.length > 0 ? briefs.join("\n\n") : null,
      folders: opens ? checkouts.map(({ copy }) => copy.root) : [],
      context: [
        ...(feedback ? ["## From the person who asked for this work", "They wrote this for this review. It comes before the brief.", feedback, ""] : []),
        ...(standards.length > 0 ? ["## The repository's own instructions", ...standards, ""] : []),
      ],
    });
    return {
      prompt, prompted, images: [],
      grant: opens ? readGrant(checkouts.map(({ copy }) => copy.root)) : null,
      note: opens ? null : `${NAME} can only open files when it runs on Claude, so it reviewed the diff alone.`,
    };
  }

  return (call) => execute(call).catch((error: unknown) => {
    if (error instanceof LiveRunDraining || call.signal.aborted) return null;
    return tryLater(deps, call.row, call.round, null, now(), error instanceof Error ? error.message : String(error));
  });
}

async function executionOf(config: InspectorConfig): Promise<Execution> {
  const { runner, model, effort } = await liveInspectorExecution(config);
  return { runner, model, effort: effort ?? null };
}
