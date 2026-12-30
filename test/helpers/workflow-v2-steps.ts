import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PrLookup } from "../../src/server/pr.ts";
import type { StepParts } from "../../src/server/workflows-v2/members/step.ts";
import type { Task, TaskRepoEntry } from "../../src/shared/types.ts";
import type { SessionActionCompletionKind, SessionActionSnapshot } from "../../src/shared/workflow.ts";
import { tempDir } from "../temp-root.mjs";
import { seedGitRepo } from "./git-fixture.ts";
import type { GraphMember } from "./workflow-v2-graph.ts";
import { taskOfV2 } from "./workflow-v2-trouble.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./workflow-v2.ts";

// Runs with steps in them. GitHub is a list of pull requests the test writes, asked through the
// real lookup, so what counts as a repository's pull request is the engine's own answer.

export const git = (repo: string, ...args: string[]): string =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

export const step = (id: string, kind: SessionActionCompletionKind, action: Partial<SessionActionSnapshot> = {}): GraphMember =>
  ({ id, kind: "session_action", action: { promptMarkdown: `Do ${id} well.`, completion: { kind }, ...action } });
export const OPEN_PR = step("Open", "pull_request");

export interface FakePr { state: "open" | "merged" | "closed"; mergedAt?: number; headSha?: string; number?: number }

export class FakeGitHub {
  /** By checkout, and in it by branch. */
  readonly prs = new Map<string, Map<string, FakePr>>();
  /** Checkouts whose remote isn't on GitHub. */
  readonly elsewhere = new Set<string>();
  down = false;
  pausedUntil: number | null = null;
  asked = 0;
  put(root: string, pr: FakePr = { state: "open" }): string {
    const branches = this.prs.get(root) ?? new Map<string, FakePr>();
    this.prs.set(root, branches.set(git(root, "branch", "--show-current"), pr));
    return this.url(root, pr);
  }
  url(root: string, pr: FakePr): string { return `https://github.com/acme/${root.split("/").at(-1)}/pull/${pr.number ?? 7}`; }
  readonly query = (async (root: string, branch: string): Promise<PrLookup> => {
    this.asked += 1;
    if (this.down || this.pausedUntil !== null) return "error";
    const pr = this.prs.get(root)?.get(branch);
    if (!pr) return null;
    const worktreeHeadSha = git(root, "rev-parse", "HEAD");
    return {
      url: this.url(root, pr), number: pr.number ?? 7, state: pr.state, mergedAt: pr.mergedAt ?? null, headSha: pr.headSha ?? worktreeHeadSha, worktreeHeadSha,
    } as unknown as PrLookup;
  }) as never;
}

export interface StepFixture extends V2Fixture {
  github: FakeGitHub;
  adopted: string[];
  /** The bound session does what it was last told: its turn starts and ends. */
  turn: (does?: () => void) => Promise<void>;
  /** Everything typed since the last time this was asked. */
  news: () => string[];
}

/** A session on a branch with a change, bound to a workflow. `task` adds the task it works for. */
export async function stepsV2(stages: GraphMember[][], options: V2FixtureOptions & { steps?: Partial<StepParts>; bind?: Parameters<V2Fixture["bind"]>[0]; task?: Partial<Task> | true } = {}): Promise<StepFixture> {
  const { createPullRequestLook } = await import("../../src/server/workflows-v2/pull-requests.ts");
  const github = new FakeGitHub();
  const adopted: string[] = [];
  const base = await createV2Fixture({
    stages, ...options,
    parts: {
      ...options.parts,
      steps: {
        look: createPullRequestLook({
          query: github.query, repository: (async (root: string) => ({ ok: !github.elsewhere.has(root) })) as never, pausedUntil: () => github.pausedUntil,
        }),
        skillCommand: (_session, id) => ({ ok: true, command: `/${id}` }),
        adopt: async (pr) => { adopted.push(pr.url); },
        ...options.steps,
      },
    },
  });
  git(base.repo, "switch", "-qc", "work");
  writeFileSync(join(base.repo, "app.txt"), "two\n");
  let read = 0;
  const f = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as StepFixture;
  Object.assign(f, {
    github, adopted,
    turn: async (does?: () => void) => {
      f.later(1_000);
      f.hook("UserPromptSubmit", f.typed.at(-1) ?? "Go.");
      f.later(1_000);
      does?.();
      f.hook("Stop");
      f.later(1_000);
      await f.pass(11_000);
    },
    news: () => { const fresh = f.typed.slice(read); read = f.typed.length; return fresh; },
  });
  if (options.task) f.registry.upsertTask({ ...taskOfV2(f, f.session().id), ...(options.task === true ? {} : options.task) });
  f.bind(options.bind);
  return f;
}

/** How a task names a repository it attached. */
export const attached = (root: string): TaskRepoEntry =>
  ({ repoRoot: root, worktreePath: root, branch: "work", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null });

/** Another repository of the task, on its own branch with a change. */
export function secondRepo(name = "lib"): string {
  const root = join(realpathSync(tempDir("workflow-v2-second-")), name);
  mkdirSync(root);
  seedGitRepo(root, { files: { "lib.txt": "one\n" }, message: "base", branch: "main" });
  git(root, "switch", "-qc", "work");
  writeFileSync(join(root, "lib.txt"), "two\n");
  return root;
}
