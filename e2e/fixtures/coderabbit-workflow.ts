import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { WorkflowCommandView, WorkflowDraftGraph, WorkflowRunDetail } from "../../src/shared/workflow.ts";
import type { DaemonHandle } from "./daemon.ts";
import { expect } from "./test.ts";

export async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return await response.json() as T;
}

function gitAt(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

export function git(daemon: DaemonHandle, ...args: string[]): string {
  return gitAt(daemon.repo, ...args);
}

function commitFixture(cwd: string, message: string): void {
  gitAt(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", message);
}

export function yaml(daemon: DaemonHandle, source: string | null): void {
  if (source !== null) writeFileSync(join(daemon.repo, ".coderabbit.yaml"), source);
  git(daemon, "add", ".");
  commitFixture(daemon.repo, "CodeRabbit fixture");
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<string> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Hold the CodeRabbit workflow fixture");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let id = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const session = sessions.find(session => session.state !== "exited");
    id = session?.id ?? "";
    return session?.state;
  }).toBe("idle");
  return id;
}

async function publishFixture(daemon: DaemonHandle, options: { group?: boolean; failingTest?: boolean }): Promise<string> {
  const grouped = options.group || options.failingTest;
  const draft: WorkflowDraftGraph = {
    nodes: [
      { id: "s", kind: "session", position: { x: 0, y: 0 } },
      { id: "cr", kind: "check", slot: "coderabbit", position: { x: 200, y: 0 } },
      { id: "e", kind: "end", outcome: "Approved", position: { x: options.failingTest ? 800 : 600, y: 0 } },
    ],
    edges: [
      { id: "a", source: "s", sourcePort: "submitted", target: "cr", targetPort: "activate" },
      { id: "p", source: "cr", sourcePort: "pass", target: grouped ? "join" : "e", targetPort: grouped ? "result" : "terminal" },
      { id: "f", source: "cr", sourcePort: "fail", target: grouped ? "join" : "s", targetPort: grouped ? "result" : "return_for_changes" },
    ],
  };
  if (grouped) {
    draft.nodes.push(
      { id: "cr2", kind: "check", slot: options.failingTest ? "test" : "coderabbit", position: { x: 200, y: 200 } },
      { id: "join", kind: "all_pass", position: { x: 400, y: 100 } },
    );
    draft.edges.push(
      { id: "a2", source: "s", sourcePort: "submitted", target: "cr2", targetPort: "activate" },
      { id: "p2", source: "cr2", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "f2", source: "cr2", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "jp", source: "join", sourcePort: "pass", target: options.failingTest ? "lint" : "e", targetPort: options.failingTest ? "activate" : "terminal" },
      { id: "jf", source: "join", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
    );
    if (options.failingTest) {
      draft.nodes.push({ id: "lint", kind: "check", slot: "lint", position: { x: 600, y: 100 } });
      draft.edges.push(
        { id: "lp", source: "lint", sourcePort: "pass", target: "e", targetPort: "terminal" },
        { id: "lf", source: "lint", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
      );
    }
  }
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Arbitrary CodeRabbit workflow", draft,
  });
  const { version } = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.id}/publish`, {
    expectedDraftRevision: 1,
  });
  return version.id;
}

export async function start(page: Page, daemon: DaemonHandle, options: {
  group?: boolean;
  failingTest?: boolean;
  maxRuns?: number;
  timeoutMs?: number;
  script?: object;
  checks?: boolean;
  builtIn?: boolean;
  version?: number;
  missingBase?: boolean;
} = {}): Promise<{ id: string; bindingId: string; sessionId: string; cwd: string }> {
  const base = git(daemon, "rev-parse", "HEAD~1");
  git(daemon, "update-ref", "refs/remotes/origin/main", base);
  git(daemon, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const sessionId = await dispatch(page, daemon);
  const sessions = await api<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions");
  const { cwd } = sessions.find(session => session.id === sessionId)!;

  // Dispatch can lease a pre-existing branch. The submission inspects that checkout.
  const config = join(daemon.repo, ".coderabbit.yaml");
  if (existsSync(config)) {
    writeFileSync(join(cwd, ".coderabbit.yaml"), readFileSync(config, "utf8"));
    gitAt(cwd, "add", ".coderabbit.yaml");
    commitFixture(cwd, "Captured CodeRabbit fixture");
  }
  if (options.missingBase) git(daemon, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true, checksEnabled: options.checks ?? true, repoAllowlist: [daemon.repo],
    defaultWorkflowId: null, checkCommands: [],
  }, "PUT");
  if (options.maxRuns !== undefined || options.timeoutMs !== undefined) {
    const path = "/api/workflow-commands/coderabbit";
    const command = await api<WorkflowCommandView>(daemon, path);
    await api(daemon, path, {
      ...command, expectedRevision: command.revision,
      maxRuns: options.maxRuns ?? command.maxRuns, timeoutMs: options.timeoutMs ?? command.timeoutMs,
    }, "PUT");
  }
  if (options.failingTest) {
    const path = "/api/workflow-commands/test";
    const command = await api<WorkflowCommandView>(daemon, path);
    await api(daemon, path, {
      ...command, expectedRevision: command.revision, defaultCommand: [process.execPath, "-e", "process.exit(3)"],
    }, "PUT");
  }
  let workflowVersionId: string;
  if (options.builtIn) {
    const versions = await api<Array<{ id: string }>>(daemon, "/api/workflows/builtin-workflow:no-mistakes-review/versions");
    workflowVersionId = (options.version ? versions.find(version => version.id.endsWith(`@${options.version}`)) : versions[0])!.id;
  } else {
    workflowVersionId = await publishFixture(daemon, options);
  }
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", { workflowVersionId, sessionId, deliveryMode: "preview" });
  if (options.script) writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify(options.script));
  const { run } = await api<{ run: { id: string } }>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "cr-initial" });
  return { id: run.id, bindingId: binding.id, sessionId, cwd };
}

export const detail = (daemon: DaemonHandle, id: string): Promise<WorkflowRunDetail> =>
  api(daemon, `/api/workflow-runs/${id}`);
