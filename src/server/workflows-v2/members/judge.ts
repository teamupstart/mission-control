import { randomUUID } from "node:crypto";
import { z } from "zod";
import { featureEnabled } from "../../feature-flags/index.ts";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { LlmImageInput, LlmRunner, LlmRunnerId, LlmToolGrant } from "@shared/llm.ts";
import type { LlmSpendContext } from "@shared/llm-spend.ts";
import type { Finding } from "@shared/workflow-v2/details.ts";
import type { PersonaSnapshot, WorkflowNodeExecutionOverride } from "@shared/workflow.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { envVar } from "@shared/harness-runtime.mjs";
import { setSpendVerdict } from "../../db.ts";
import { isolatedGitEnvironment } from "../../git/worktree-tree.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { llmRunner } from "../../llm/index.ts";
import type { ReviewScheduler } from "../../llm/review-scheduler.ts";
import { parseModelReply, runStructured, type ModelReplyMiss } from "../../llm/structured.ts";
import { readStandardsFromGitTree } from "../../standards.ts";
import { run as runProcess } from "../../util/exec.ts";
import { copiedFile } from "../copy.ts";
import { splitPatch, type FilePatch } from "../diff-text.ts";
import type { V2Evidence } from "../evidence.ts";
import type { V2Files } from "../files.ts";
import { resolveWorkflowNodeExecution } from "../library.ts";
import { judgePrompt, type PromptInput, type PromptRepo } from "../prompt.ts";
import type { CopyRepo, ResultRow, V2Store } from "../store.ts";
import { V2_TIMES } from "../times.ts";
import type { MemberOutcome, RoundContext, StageMember } from "./member.ts";

const TIMEOUT_MS = Number(envVar("WORKFLOW_PERSONA_TIMEOUT_MS") ?? 600_000);
const READ_TOOLS = ["Read", "Grep", "Glob"];
const DOCUMENT = /\.(md|mdx|txt|rst|adoc)$/i;
const DOCUMENT_BYTES = 64 * 1_024;
const SMALL_FILE_BYTES = 8 * 1_024;
const MAX_TEXTS = 80;

/** Secret files a judge can't open, under any folder it may read, and the operator's own folders. */
function denied(roots: readonly string[]): string[] {
  const secrets = [
    ".env", ".env.*", "credentials*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*", "id_ecdsa*",
    ".npmrc", ".netrc", ".git/config", "secrets.json", "secrets.y*ml", "auth.json",
  ];
  return [
    ...roots.flatMap((root) => secrets.map((name) => `/${root}/**/${name}`)),
    ...[".ssh", ".aws", ".claude", ".codex"].map((folder) => `//Users/*/${folder}/**`),
  ];
}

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

export interface JudgeDeps {
  store: V2Store;
  evidence: V2Evidence;
  files: V2Files;
  schedule: ReviewScheduler;
  runner?: (id: LlmRunnerId) => LlmRunner;
  resolve?: typeof resolveWorkflowNodeExecution;
  canOpenFiles?: () => boolean;
  now?: () => number;
}

/** One judge: one model call, whose verdict is its result. */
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
        return failed(error instanceof Error ? error.message : String(error));
      })
      .then((outcome) => {
        calls.delete(row.id);
        if (outcome && !stop.signal.aborted) round.settle(row, outcome);
      });
    calls.set(row.id, { stop, done });
  };

  const failed = (error: string): MemberOutcome => ({ is: "retry", at: now() + V2_TIMES.judgeRetry(), error });

  async function judge(row: ResultRow, round: RoundContext, signal: AbortSignal): Promise<MemberOutcome | null> {
    const node = round.version.graph.nodes.find((item) => item.id === row.nodeId);
    if (node?.kind !== "persona") return { is: "skipped", note: "This judge isn't in the workflow any more." };
    const execution = (deps.resolve ?? resolveWorkflowNodeExecution)(node);
    const runner = (deps.runner ?? llmRunner)(execution.runner.id);
    deps.store.results.update(row.id, {
      state: "running", tries: row.tries + 1, nextAt: null, runner: execution.runner.id, model: execution.model.id, updatedAt: now(),
    });
    const { prompt, images, grant, note } = await gather(row, round, node, runner);
    if (signal.aborted) return null;
    let callId = "";
    const result = await deps.schedule(() => runStructured(
      (request) => {
        callId = randomUUID();
        return runner.run(request, {
          signal,
          role: "workflow:persona",
          model: execution.model.id,
          ...(execution.effort?.level ? { effort: execution.effort.level } : {}),
          timeoutMs: TIMEOUT_MS,
          images,
          ...(grant ? { grant } : {}),
          spendContext: spend(round, node, row, callId),
        });
      },
      prompt, readVerdict, node.persona.name, undefined, { deferOnDrain: true },
    ), undefined, { signal });
    if (result.kind === "failed") return result.cause === "cancelled" ? null : failed(result.reason);
    setSpendVerdict(callId, result.value.verdict);
    if (result.value.verdict === "pass") {
      return { is: "passed", summary: result.value.summary, ...(note ? { note } : {}) };
    }
    return { is: "failed", summary: result.value.summary, findings: result.value.findings };
  }

  async function gather(row: ResultRow, round: RoundContext, node: JudgeNode, runner: LlmRunner): Promise<{
    prompt: string; images: LlmImageInput[]; grant: LlmToolGrant | null; note: string | null;
  }> {
    const copy = round.round.copies.at(-1);
    const wantsFiles = node.persona.repositoryAccess === "read"
      && (deps.canOpenFiles ?? (() => featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)))();
    const opens = wantsFiles && runner.sandbox !== null && READ_TOOLS.every((tool) => runner.sandbox!.tools.includes(tool));
    const before = deps.store.roundOf(round.run.id, round.round.round - 1)?.copies.at(-1);
    const repos: PromptRepo[] = [];
    for (const repo of copy?.repos ?? []) {
      repos.push(await repository(repo, before?.repos.find((item) => item.slot === repo.slot)?.commit ?? null, opens));
    }

    const evidence = deps.evidence.latest(round.run, round.round.round);
    const images: LlmImageInput[] = [];
    const items: PromptInput["evidence"][number][] = [];
    const gone: string[] = [];
    for (const item of evidence) {
      const data = item.droppedReason ? null : deps.files.read(item.sha256);
      if (!data) {
        gone.push(`${item.path}: ${item.droppedReason ?? "its content isn't kept any more."}`);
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
    }

    const results = deps.store.resultsOf(round.run.id);
    const member = round.run.members[row.nodeId];
    const { text: prompt } = judgePrompt({
      persona: node.persona,
      feedback: member?.feedback ?? null,
      round: round.round.round,
      request: round.round.requestText,
      summary: round.round.summary,
      messages: round.round.messages,
      evidence: items,
      evidenceNotes: gone.map((line) => `Not shown: ${line}`),
      commands: results
        .filter((result) => result.kind === "command" && result.round === round.round.round && result.state === "done")
        .map((result) => ({
          name: round.run.members[result.nodeId]?.name ?? "Command", outcome: result.outcome ?? "unknown",
          exitCode: result.exitCode, text: result.summary ?? result.note ?? "",
        })),
      repos,
      earlier: results
        .filter((result) => result.nodeId === row.nodeId && result.round < round.round.round && result.state === "done"
          && result.outcome !== "skipped" && result.reusedRound === null)
        .map((result) => ({
          round: result.round, outcome: result.outcome === "passed" ? "you passed it" : "you sent it back",
          summary: result.summary ?? "", findings: result.findings,
        })),
    });
    const roots = repos.flatMap((repo) => (repo.folder ? [repo.folder] : []));
    return {
      prompt,
      images,
      grant: roots.length > 0
        ? { tools: READ_TOOLS, cwd: roots[0]!, additionalDirs: roots.slice(1), denyPaths: denied(roots) }
        : null,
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
      omittedBytes: repo.omittedBytes, folder: opens ? repo.root : null,
    };
  }

  function spend(round: RoundContext, node: JudgeNode, row: ResultRow, callId: string): LlmSpendContext {
    return {
      conversationKey: round.binding.noteKey,
      ...(round.binding.taskId ? { taskId: round.binding.taskId } : {}),
      ...(round.session?.prUrl ? { prUrl: round.session.prUrl } : {}),
      workflowId: round.version.workflowId,
      workflowName: round.workflowName,
      workflowRunId: round.run.id,
      round: round.round.round,
      attemptId: row.id,
      judgeKey: node.persona.sourcePersonaId,
      judgeName: node.persona.name,
      callId,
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

async function changedBetween(repo: Pick<CopyRepo, "root" | "commit">, before: string): Promise<Set<string> | null> {
  const result = await runProcess("git", ["-C", repo.root, "diff", "--name-only", "-z", before, repo.commit], {
    timeoutMs: 30_000, env: isolatedGitEnvironment(),
  });
  return result.code === 0 && !result.outcomeUnknown ? new Set(result.stdout.split("\0").filter(Boolean)) : null;
}
