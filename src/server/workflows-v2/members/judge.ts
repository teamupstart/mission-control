import { z } from "zod";
import { featureEnabled } from "../../feature-flags/index.ts";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { LlmImageInput, LlmRunner } from "@shared/llm.ts";
import type { Finding } from "@shared/workflow-v2/details.ts";
import type { PersonaSnapshot, WorkflowNodeExecutionOverride } from "@shared/workflow.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { isolatedGitEnvironment } from "../../git/worktree-tree.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { parseModelReply, type ModelReplyMiss } from "../../llm/structured.ts";
import { readStandardsFromGitTree } from "../../standards.ts";
import { run as runProcess } from "../../util/exec.ts";
import { outputTail } from "../command-rows.ts";
import { copiedFile } from "../copy.ts";
import { splitPatch, type FilePatch } from "../diff-text.ts";
import type { V2Evidence } from "../evidence.ts";
import type { V2Files } from "../files.ts";
import { resolveWorkflowNodeExecution } from "../library.ts";
import { planOfItem } from "../plans.ts";
import { judgePrompt, type PromptEvidence, type PromptInput, type PromptRepo } from "../prompt.ts";
import type { CopyRepo, ResultRow } from "../store.ts";
import { askModel, opensFiles, readGrant, tryLater, type AskDeps, type Question } from "./ask-model.ts";
import type { MemberOutcome, RoundContext, StageMember } from "./member.ts";

const DOCUMENT = /\.(md|mdx|txt|rst|adoc)$/i;
const DOCUMENT_BYTES = 64 * 1_024;
const SMALL_FILE_BYTES = 8 * 1_024;
const MAX_TEXTS = 80;

const text = z.string().nullish().transform((value) => value?.trim() ?? "");
/** V1's reply, read generously: evidence references are kept out of it, so they can't be wrong. */
const VerdictSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  summary: text,
  approvalDetails: z.object({ reason: text }).nullish().catch(null),
  requestedChanges: z.array(z.object({
    title: text,
    rationale: text,
    path: z.string().nullish().catch(null),
    line: z.number().nullish().catch(null),
  })).nullish().catch(null),
});

export type Verdict = { verdict: "pass"; summary: string } | { verdict: "fail"; summary: string; findings: Finding[] };

export function readVerdict(raw: string): Verdict | ModelReplyMiss {
  const reply = parseModelReply(raw, VerdictSchema);
  if (!("verdict" in reply)) return reply;
  if (reply.verdict === "pass") {
    return { verdict: "pass", summary: reply.summary || reply.approvalDetails?.reason || "Passed." };
  }
  const findings = (reply.requestedChanges ?? []).filter((item) => item.title || item.rationale).map((item): Finding => ({
    title: item.title || item.rationale.slice(0, 120),
    detail: item.rationale || item.title,
    ...(item.path ? { path: item.path } : {}),
    ...(item.line && item.line > 0 ? { line: Math.trunc(item.line) } : {}),
  }));
  const summary = reply.summary || findings[0]?.title || "The judge sent the work back without saying why.";
  // A fail that lists nothing still says something: its summary is what it wants changed.
  return { verdict: "fail", summary, findings: findings.length ? findings : [{ title: "What the judge said", detail: summary }] };
}

interface JudgeNode { persona: PersonaSnapshot; executionOverride?: WorkflowNodeExecutionOverride }

export interface JudgeDeps extends AskDeps {
  evidence: V2Evidence;
  files: V2Files;
  resolve?: typeof resolveWorkflowNodeExecution;
  canOpenFiles?: () => boolean;
}

/** One judge: one model call, whose verdict is its result. What stops the call is handled here. */
export function createJudge(deps: JudgeDeps): StageMember & { settled(): Promise<void> } {
  const now = deps.now ?? Date.now;
  const calls = new Map<string, { stop: AbortController; done: Promise<void> }>();

  const ask = (row: ResultRow, round: RoundContext): void => {
    if (calls.has(row.id)) return;
    const stop = new AbortController();
    const done = judge(row, round, stop.signal)
      .catch((error: unknown): MemberOutcome | null => {
        // The daemon is stopping. The row stays as it is, and the judge is asked again after it.
        if (error instanceof LiveRunDraining || stop.signal.aborted) return null;
        return tryLater(deps, row, round, null, now(), error instanceof Error ? error.message : String(error));
      })
      .then((outcome) => {
        calls.delete(row.id);
        try {
          if (outcome && !stop.signal.aborted) round.settle(row, outcome);
        } finally {
          // After its outcome, so a member that has just finished is never told as one that waits.
          round.atWork(row, false);
        }
      }, (error: unknown) => {
        // Not even its next try could be written down. It is asked again as after a restart.
        calls.delete(row.id);
        round.atWork(row, false);
        throw error;
      });
    calls.set(row.id, { stop, done });
  };

  async function judge(row: ResultRow, round: RoundContext, signal: AbortSignal): Promise<MemberOutcome | null> {
    const node = round.version.graph.nodes.find((item) => item.id === row.nodeId);
    if (node?.kind !== "persona") return { is: "skipped", note: "This judge isn't in the workflow any more." };
    const execution = (deps.resolve ?? resolveWorkflowNodeExecution)(node);
    // Of the prompt it answers, which is the last one that was made.
    let planCut = false;
    const asked = await askModel(deps, {
      row, round, signal, name: node.persona.name, judgeKey: node.persona.sourcePersonaId,
      execution: { runner: execution.runner, model: execution.model, effort: execution.effort?.level ?? null },
      gather: async (runner, halved) => {
        const question = await gather(row, round, node, runner, halved);
        ({ planCut } = question);
        return question;
      },
      read: readVerdict, verdict: (answer) => answer.verdict,
    });
    if (!asked || "outcome" in asked) return asked?.outcome ?? null;
    const { answer, notes } = asked;
    if (answer.verdict === "fail") return { is: "failed", summary: answer.summary, findings: answer.findings, ...(planCut ? { planCut } : {}) };
    return { is: "passed", summary: answer.summary, ...(notes.length > 0 ? { note: notes.join(" ") } : {}), ...(planCut ? { planCut } : {}) };
  }

  async function gather(row: ResultRow, round: RoundContext, node: JudgeNode, runner: LlmRunner, halved: number): Promise<Question & { planCut: boolean }> {
    const copy = round.round.copies.at(-1);
    const wantsFiles = node.persona.repositoryAccess === "read"
      && (deps.canOpenFiles ?? (() => featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)))();
    const opens = wantsFiles && opensFiles(runner);
    const before = deps.store.roundOf(round.run.id, round.round.round - 1)?.copies.at(-1);
    const repos: PromptRepo[] = [];
    for (const repo of copy?.repos ?? []) {
      repos.push(await repository(repo, before?.repos.find((item) => item.slot === repo.slot)?.commit ?? null, opens));
    }

    const evidence = deps.evidence.latest(round.run, round.round.round);
    const images: LlmImageInput[] = [];
    const items: PromptEvidence[] = [];
    const gone: string[] = [];
    const planItems = new Set<PromptEvidence>();
    let planCut = false;
    for (const item of evidence) {
      const data = item.droppedReason ? null : deps.files.read(item.sha256);
      if (!data) {
        gone.push(`${item.path}: ${item.droppedReason ?? "its content isn't kept any more."}`);
        planCut ||= planOfItem(item.itemKey) !== null;
        continue;
      }
      if (item.kind === "image") {
        images.push({
          id: item.id, path: deps.files.path(item.sha256!), sha256: item.sha256!, bytes: item.bytes,
          mimeType: item.mime as LlmImageInput["mimeType"],
        });
      }
      items.push({
        label: item.path, caption: item.caption, kind: item.kind, exitCode: item.exitCode,
        round: item.runId === round.run.id ? item.round : null,
        text: item.kind === "image" ? null : data.toString("utf8"),
      });
      if (planOfItem(item.itemKey)) planItems.add(items.at(-1)!);
    }

    // Images take room in the prompt too. The newest ones show the work as it is now.
    for (const image of images.splice(0, images.length - Math.ceil(images.length / 2 ** halved))) {
      const [item] = items.splice(items.findIndex((candidate) => candidate.kind === "image"), 1);
      gone.push(`${item?.label ?? image.id}: the prompt was too long for this image.`);
    }

    const results = deps.store.resultsOf(round.run.id);
    const member = round.run.members[row.nodeId];
    const { text: prompt, evidenceLeftOut } = judgePrompt({
      persona: node.persona,
      feedback: member?.feedback ?? null,
      round: round.round.round,
      request: round.round.requestText,
      summary: round.round.summary,
      messages: round.round.messages,
      evidence: items,
      evidenceNotes: gone.map((line) => `Not shown: ${line}`),
      commands: commandLines(deps.files, round, results),
      repos,
      earlier: results
        .filter((result) => result.nodeId === row.nodeId && result.round < round.round.round && result.state === "done"
          && result.outcome !== "skipped" && result.reusedRound === null)
        .map((result) => ({
          round: result.round, outcome: result.outcome === "passed" ? "you passed it" : "you sent it back",
          summary: result.summary ?? "", findings: result.findings,
        })),
    }, halved);
    const roots = repos.flatMap((repo) => (repo.folder ? [repo.folder] : []));
    return {
      prompt,
      planCut: planCut || evidenceLeftOut.some((item) => planItems.has(item)),
      images,
      grant: readGrant(roots),
      note: wantsFiles && !opens ? `${node.persona.name} can only open files when it runs on Claude, so it reviewed the diff and the evidence alone.` : null,
    };
  }

  async function repository(repo: CopyRepo, before: string | null, opens: boolean): Promise<PromptRepo> {
    const diff = deps.files.read(repo.diffSha)?.toString("utf8") ?? "";
    const shown = repo.files.filter((file) => approvedPath(file.path));
    const patches = splitPatch(diff, shown).files;
    const fresh = before ? await changedBetween(repo, before) : null;
    // What the session changed since the judge last looked comes first, so it is never what is cut.
    const ordered: FilePatch[] = fresh
      ? [...patches.filter((file) => fresh.has(file.path)), ...patches.filter((file) => !fresh.has(file.path))]
      : patches;
    const texts: Array<{ path: string; text: string }> = [];
    for (const file of shown) {
      if (texts.length >= MAX_TEXTS) break;
      if (file.insertions === null) continue;
      const content = await copiedFile(repo, file.path, DOCUMENT.test(file.path) ? DOCUMENT_BYTES : SMALL_FILE_BYTES);
      if (content !== null) texts.push({ path: file.path, text: content });
    }
    const standards = await readStandardsFromGitTree(repo.root, repo.commit, repo.files.map((file) => file.path))
      .catch(() => ({ docs: [] }));
    return {
      slot: repo.slot, name: repo.name, note: repo.note, files: repo.files, patches: ordered, texts,
      standards: standards.docs.map((doc) => ({ path: doc.path, text: doc.text })),
      omittedBytes: repo.omittedBytes, folder: opens && repo.commit ? repo.root : null,
    };
  }

  return {
    kind: "judge",
    start: ask,
    check(row, round) {
      // Running without a call of ours: the daemon was restarted in the middle of it.
      if (row.state === "running" || (row.state === "retry" && (row.nextAt ?? 0) <= now())) ask(row, round);
    },
    async cancel(row) {
      const call = calls.get(row.id);
      call?.stop.abort();
      await call?.done;
    },
    /** Every call that is running now has ended. For shutdown and for tests. */
    async settled() {
      await Promise.all([...calls.values()].map((call) => call.done));
    },
  };
}

/** What each Command of the workflow says about this round, or last said. */
function commandLines(files: V2Files, round: RoundContext, results: readonly ResultRow[]): PromptInput["commands"] {
  const now = round.round.round;
  return Object.entries(round.run.members).filter(([, member]) => member.kind === "command").map(([nodeId, { name }]) => {
    const mine = results.filter((result) => result.nodeId === nodeId && result.state === "done");
    const own = mine.find((result) => result.round === now);
    // Skipped this time, for example because its runs are used up. What it said before still helps.
    const last = own?.outcome === "skipped" || !own ? mine.filter((result) => result.round < now && result.outcome !== "skipped").at(-1) : null;
    const shown = last ?? own;
    const status = own ? last ? `not run again since round ${last.round}` : own.outcome === "skipped" ? "skipped" : null
      : last ? `not finished in this round yet. This is from round ${last.round}` : "not finished yet";
    return {
      name, outcome: [shown && shown.outcome !== "skipped" ? shown.outcome : null, status].filter(Boolean).join(", "),
      exitCode: shown?.exitCode ?? null,
      text: [own && last ? own.note : null, shown?.summary ?? shown?.note, shown ? outputTail(files, shown) : null].filter(Boolean).join("\n"),
    };
  });
}

async function changedBetween(repo: Pick<CopyRepo, "root" | "commit">, before: string): Promise<Set<string> | null> {
  const result = await runProcess("git", ["-C", repo.root, "diff", "--name-only", "-z", before, repo.commit], {
    timeoutMs: 30_000, env: isolatedGitEnvironment(),
  });
  return result.code === 0 && !result.outcomeUnknown ? new Set(result.stdout.split("\0").filter(Boolean)) : null;
}
