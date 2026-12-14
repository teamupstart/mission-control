import { parseArgs, type FlagSpec } from "../args.ts";
import { postDaemon, readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { emitJson, usageError } from "../present/output.ts";
import { printable, watchRun } from "../run-watch.ts";
import type { RunWatchLine } from "../../shared/home-dispatch-run-watch.ts";
import {
  failNamed,
  readCatalog,
  resolveEffort,
  resolveModel,
  resolveProvider,
  resolveRepo,
  resolveWorkflow,
  type Named,
} from "../resolve/named.ts";
import { AFTER_WORK_DEFAULT, AFTER_WORK_NONE } from "../../shared/home-dispatch-catalog.ts";
import {
  RUN_STEP_LABELS,
  RunAnswerSchema,
  RunRefusalSchema,
  RunStatusSchema,
  type RunPlan,
  type RunRequest,
  type RunResult,
  type RunStatus,
  type RunTask,
} from "../../shared/home-dispatch-run.ts";
import { TASK_KIND_INFO } from "../../shared/task.ts";
import { TASK_KINDS, type TaskKind } from "../../shared/types.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl run`: creates and starts a task at once, with no confirmation. The CLI sends only what the
// operator set; the daemon (`POST /dispatch/run`) resolves every other setting the way the
// dashboard's Dispatch form does and refuses what the form would refuse, so no default or rule is
// kept here. After creating, it waits for the session to be confirmed running.

const USAGE =
  "mctl run <prompt> [--kind <kind>] [--after-work <workflow|none>] [--agent <provider>] [--model <model>] [--effort <effort>] [--repo <name|path>] [--dry-run] [--watch] [--json] [--no-color] [--timeout <seconds>]";

const SPECS: readonly FlagSpec[] = [
  { name: "kind", takesValue: true },
  { name: "after-work", takesValue: true },
  { name: "agent", takesValue: true },
  { name: "model", takesValue: true },
  { name: "effort", takesValue: true },
  { name: "repo", takesValue: true },
  { name: "timeout", takesValue: true },
  { name: "dry-run", takesValue: false },
  { name: "json", takesValue: false },
  { name: "watch", takesValue: false },
  { name: "no-color", takesValue: false },
];

/** How long a launch may take before `mctl run` stops waiting: exit 3, the task keeps starting. */
export const DEFAULT_WAIT_SECONDS = 90;
/** The longest `--timeout` accepted, so a typo cannot wait for a day. */
const MAX_WAIT_SECONDS = 3600;
const POLL_MS = 500;
/** Creating a task checks the repository and the Workflow, which can take a moment on a loaded machine. */
const RUN_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 5000;
const SPINNER = ["|", "/", "-", "\\"];

/** `90`, `90s` or `2m` as seconds, or null when it is not a positive duration within the limit. */
export function parseTimeout(input: string): number | null {
  const match = /^(\d+)([sm]?)$/.exec(input.trim().toLowerCase());
  if (!match) return null;
  const seconds = Number(match[1]) * (match[2] === "m" ? 60 : 1);
  return seconds >= 1 && seconds <= MAX_WAIT_SECONDS ? seconds : null;
}

/**
 * A kind by slug or display name. A kind the daemon knows but does not start from here (pipeline)
 * is passed through by its slug, so the daemon refuses it with the dashboard's own reason instead
 * of this file guessing one.
 */
async function resolveKindToRun(io: CliIo, input: string): Promise<Named<{ slug: string }>> {
  const catalog = await readCatalog(io, "kinds");
  if (!catalog.ok) return catalog;
  const choices: Choice[] = catalog.value.kinds.map((k) => ({ slug: k.slug, label: k.name }));
  const match = matchChoice("kind", input, choices, { listCommand: "mctl get kinds" });
  if (match.ok) return { ok: true, value: { slug: match.slug } };
  const wanted = input.trim().toLowerCase();
  const known = TASK_KINDS.find((kind) => kind === wanted || TASK_KIND_INFO[kind].label.toLowerCase() === wanted);
  if (known) return { ok: true, value: { slug: known } };
  return { ok: false, message: match.message, code: 2 };
}

/** A model with no provider named: any provider's model matches, and the daemon checks it against the kind's provider. */
async function resolveModelOfAny(io: CliIo, input: string): Promise<Named<Choice>> {
  const catalog = await readCatalog(io, "models");
  if (!catalog.ok) return catalog;
  const seen = new Map<string, Choice>();
  for (const provider of catalog.value.providers) for (const model of provider.models) seen.set(model.slug, { slug: model.slug, label: model.name });
  const match = matchChoice("model", input, [...seen.values()], { listCommand: "mctl get models" });
  return match.ok ? { ok: true, value: match.choice } : { ok: false, message: match.message, code: 2 };
}

async function resolveEffortOfAny(io: CliIo, input: string): Promise<Named<Choice>> {
  const catalog = await readCatalog(io, "models");
  if (!catalog.ok) return catalog;
  const levels = [...new Set(catalog.value.providers.flatMap((provider) => provider.efforts))];
  const match = matchChoice("effort", input, levels.map((slug) => ({ slug, label: slug })), { listCommand: "mctl get models" });
  return match.ok ? { ok: true, value: match.choice } : { ok: false, message: match.message, code: 2 };
}

/** The repository to run in: `--repo`, else the one holding the working directory, else a picker on a terminal. */
async function resolveRunRepo(io: CliIo, flag: string | undefined): Promise<Named<{ path: string }> | { ok: false; code: 130 }> {
  if (flag !== undefined) {
    const repo = await resolveRepo(io, flag);
    return repo.ok ? { ok: true, value: { path: repo.value.path } } : repo;
  }
  const catalog = await readCatalog(io, "repos");
  if (!catalog.ok) return catalog;
  const here = catalog.value.repos.find((repo) => repo.default);
  if (here) return { ok: true, value: { path: here.path } };
  const interactive = io.stdinIsTty && io.stdoutIsTty === true && io.pick !== undefined;
  if (!interactive) {
    return { ok: false, code: 2, message: `${io.cwd} is not inside a workspace repository. Name one with --repo <name|path>; \`mctl get repos\` lists them` };
  }
  if (catalog.value.repos.length === 0) {
    return { ok: false, code: 1, message: "Mission Control has no workspace repositories to run in" };
  }
  const index = await io.pick!("Which repository is this for?", catalog.value.repos.map((repo) => ({ label: repo.name, detail: repo.path })));
  if (index === null) return { ok: false, code: 130 };
  return { ok: true, value: { path: catalog.value.repos[index]!.path } };
}

/** One shell word: left bare when it is plainly safe, else single-quoted, so a path with spaces stays one argument. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.:@%+=,~-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}

const mark = (setting: { label: string; default: boolean }): string => (setting.default ? `${setting.label} (default)` : setting.label);

/** The summary, one setting a line, each marked when nobody chose it. */
export function summaryLines(plan: RunPlan, task: RunTask | undefined, preview: boolean, prompt: string): string[] {
  const where = task?.branch ? `${plan.repo.name} @ ${task.branch}` : plan.repo.name;
  const heading = preview
    ? `Preview: would start "${prompt.split("\n")[0]!.slice(0, 80)}". Nothing was created.`
    : `Started "${task?.title ?? prompt.split("\n")[0]!.slice(0, 80)}"${task?.callSign ? ` as ${task.callSign}` : ""}`;
  return [
    heading,
    `  kind        ${mark(plan.kind)}`,
    `  repository  ${where}`,
    `  after work  ${mark(plan.afterWork)}`,
    `  provider    ${mark(plan.provider)}`,
    `  model       ${mark(plan.model)}`,
    `  effort      ${mark(plan.effort)}`,
  ];
}

/** Next steps that name only commands `mctl --help` lists, so a hint never points at a stub. */
async function nextSteps(name: string | undefined): Promise<string[]> {
  const { findCommand } = await import("./index.ts");
  const listed = (command: string) => findCommand(command)?.implemented === true;
  const steps: string[] = [];
  if (listed("ls")) steps.push("mctl ls");
  if (name && listed("open")) steps.push(`mctl open ${name}`);
  return steps;
}

const nameOf = (task: RunTask | undefined): string | undefined => task?.callSign ?? task?.title;

export const command: CommandSpec = {
  name: "run",
  summary: "Create and start a task",
  usage: USAGE,
  owner: "P13",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "run", parsed.message, USAGE);
    const { flags, values, positionals } = parsed.args;
    const json = flags.has("json");
    const dryRun = flags.has("dry-run");
    const watch = flags.has("watch") && !dryRun;
    if (positionals.length > 1) return usageError(io, "run", `unexpected argument ${positionals[1]}. Quote the prompt so it is one argument`, USAGE);
    const prompt = positionals[0]?.trim() ?? "";
    if (prompt === "") return usageError(io, "run", "missing <prompt>. Say what the task should do", USAGE);
    let waitSeconds = DEFAULT_WAIT_SECONDS;
    const timeoutFlag = values.get("timeout")?.[0];
    if (timeoutFlag !== undefined) {
      const seconds = parseTimeout(timeoutFlag);
      if (seconds === null) return usageError(io, "run", `--timeout ${timeoutFlag} is not a number of seconds from 1 to ${MAX_WAIT_SECONDS} (90, 90s or 2m)`, USAGE);
      waitSeconds = seconds;
    }

    // Names first, all of them, so a typo is reported before the daemon is asked to create anything.
    const request: RunRequest = { prompt, repo: "" };
    const stop = (failure: Extract<Named<unknown>, { ok: false }>) => failNamed(io, "run", USAGE, failure);

    const kindInput = values.get("kind")?.[0];
    if (kindInput !== undefined) {
      const kind = await resolveKindToRun(io, kindInput);
      if (!kind.ok) return stop(kind);
      request.kind = kind.value.slug as TaskKind;
    }
    const afterWork = values.get("after-work")?.[0];
    if (afterWork !== undefined) {
      const workflow = await resolveWorkflow(io, afterWork);
      if (!workflow.ok) return stop(workflow);
      const choice = workflow.value;
      if (choice.slug === AFTER_WORK_NONE) request.workflowId = null;
      else if (choice.slug !== AFTER_WORK_DEFAULT && choice.id) request.workflowId = choice.id;
    }
    const agentInput = values.get("agent")?.[0];
    let provider: string | undefined;
    if (agentInput !== undefined) {
      const agent = await resolveProvider(io, agentInput);
      if (!agent.ok) return stop(agent);
      provider = agent.value.slug;
      request.agent = provider as RunRequest["agent"];
    }
    const modelInput = values.get("model")?.[0];
    if (modelInput !== undefined) {
      const model = provider ? await resolveModel(io, modelInput, provider) : await resolveModelOfAny(io, modelInput);
      if (!model.ok) return stop(model);
      request.model = model.value.slug;
    }
    const effortInput = values.get("effort")?.[0];
    if (effortInput !== undefined) {
      const effort = provider ? await resolveEffort(io, effortInput, provider) : await resolveEffortOfAny(io, effortInput);
      if (!effort.ok) return stop(effort);
      request.effort = effort.value.slug;
    }

    const repo = await resolveRunRepo(io, values.get("repo")?.[0]);
    if (!repo.ok) {
      if (repo.code === 130) {
        io.stderr("mctl run: cancelled\n");
        return 130;
      }
      return stop(repo as Extract<Named<unknown>, { ok: false }>);
    }
    request.repo = repo.value.path;
    if (dryRun) request.dryRun = true;

    const sent = await postDaemon(io, "/dispatch/run", request, RUN_TIMEOUT_MS);
    if (!sent.ok) {
      const refusal = RunRefusalSchema.safeParse(sent.body);
      if (!refusal.success) {
        io.stderr(`mctl run: ${sent.problem}${sent.status === null ? ". The task may have been created; run `mctl ls` to check" : ""}\n`);
        return 1;
      }
      const { error, code, fix } = refusal.data;
      const hint = fix ? `. Fix it with \`mctl trust grant ${shellQuote(request.repo)}\`` : "";
      // A script that asked for JSON gets the refusal as its one object, with the exit code unchanged.
      // Under --watch no task exists to watch, so the watch stream stays empty: the reason is on stderr.
      if (json && !watch) emitJson(io, { outcome: "refused", reason: error, ...(fix ? { fix } : {}) } satisfies RunResult);
      if (code === "invalid") return usageError(io, "run", `${error}. Nothing was created`, USAGE);
      io.stderr(`mctl run: ${error}${hint}. Nothing was created\n`);
      return 1;
    }
    const answer = RunAnswerSchema.safeParse(sent.body);
    if (!answer.success) {
      io.stderr(`mctl run: ${UNREADABLE_ANSWER_PROBLEM}\n`);
      return 1;
    }
    const { plan, task, preview } = answer.data;
    if (preview || !task) {
      if (json) emitJson(io, { outcome: "preview", plan } satisfies RunResult);
      else io.stdout(summaryLines(plan, undefined, true, prompt).join("\n") + "\n");
      return 0;
    }

    return await waitForRunning(io, { plan, task, prompt, json, waitSeconds, watch, noColor: flags.has("no-color") });
  },
};

interface Waiting {
  plan: RunPlan;
  task: RunTask;
  prompt: string;
  json: boolean;
  waitSeconds: number;
  /** Keep watching the task after it starts, until it ends. */
  watch: boolean;
  noColor: boolean;
}

async function waitForRunning(io: CliIo, wait: Waiting): Promise<number> {
  const { plan, json } = wait;
  const clock = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const spin = io.stdinIsTty && io.stdoutIsTty === true;
  const deadline = clock() + wait.waitSeconds * 1000;

  let interrupted = false;
  let wake: (() => void) | undefined;
  const interrupt = new Promise<void>((resolve) => { wake = resolve; });
  // Ctrl-C also cancels a status request still in flight, so a late answer cannot turn a detach into a success.
  const detach = new AbortController();
  const stopListening = io.onInterrupt?.(() => { interrupted = true; detach.abort(); wake?.(); });

  let task = wait.task;
  let status: RunStatus | null = null;
  let frame = 0;
  let drew = false;
  const clearSpinner = () => {
    if (drew) io.stderr("\r\x1b[K");
    drew = false;
  };
  try {
    for (;;) {
      // Bounded by what is left of the window, so a slow answer cannot hold a short --timeout open.
      const left = Math.max(1, deadline - clock());
      const reading = await readDaemon(io, "/dispatch/runs/" + encodeURIComponent(task.id), Math.min(STATUS_TIMEOUT_MS, left), detach.signal);
      if (interrupted) break;
      // An answer that arrives after the window is too late to act on: a late `running` must not start a watch.
      const late = clock() > deadline;
      if (reading.ok) {
        const read = late ? null : RunStatusSchema.safeParse(reading.body);
        if (read?.success) {
          status = read.data;
          task = read.data.task;
          if (status.outcome !== "starting") break;
        }
      } else if (reading.status === 404) {
        clearSpinner();
        // Headless mode turned off mid-wait is the daemon's feature gate, not a missing task: the task goes on.
        const body = reading.body as { feature?: unknown } | null;
        if (body?.feature === "headless-mode") {
          if (wait.watch && json) emitJson(io, { line: "outcome", outcome: "starting", ...(nameOf(task) ? { name: nameOf(task) } : {}), taskId: task.id, reason: reading.problem } satisfies RunWatchLine);
          else if (json) emitJson(io, { outcome: "starting", ...(nameOf(task) ? { name: nameOf(task) } : {}), task, plan } satisfies RunResult);
          io.stderr(`mctl run: ${reading.problem}. ${nameOf(task) ?? "The task"} was created and keeps starting\n`);
          return 1;
        }
        // Under `--watch --json` stdout is watch lines only, so the loss ends with an outcome line.
        if (wait.watch && json) {
          emitJson(io, { line: "outcome", outcome: "stream_lost", ...(nameOf(task) ? { name: nameOf(task) } : {}), taskId: task.id, reason: "the daemon no longer has the task" } satisfies RunWatchLine);
        }
        io.stderr(`mctl run: the daemon no longer has ${nameOf(task) ?? "the task"}\n`);
        return 1;
      }
      if (interrupted || late || clock() >= deadline) break;
      if (spin) {
        const step = status?.step ? RUN_STEP_LABELS[status.step] : "starting";
        io.stderr(`\r\x1b[K${SPINNER[frame++ % SPINNER.length]} ${nameOf(task) ?? "task"}: ${step}`);
        drew = true;
      }
      await Promise.race([sleep(POLL_MS), interrupt]);
      if (interrupted) break;
    }
  } finally {
    stopListening?.();
    clearSpinner();
  }

  const name = nameOf(task);
  const result = (outcome: RunResult["outcome"], extra: Partial<RunResult> = {}): RunResult => ({ outcome, ...(name ? { name } : {}), task, plan, ...extra });
  const state = status?.taskStatus ?? "starting";

  // A task that ended between two polls (`finished`) can still have After work running, and its ending is
  // the stream's to report, so a watch opens the stream for it as it does for a running task.
  if (wait.watch && (status?.outcome === "running" || status?.outcome === "finished")) {
    // The timeline replaces the one-object result, so `--json` stays one event per line.
    if (!json) io.stdout(summaryLines(plan, task, false, wait.prompt).join("\n") + "\n\n");
    const openListed = (await import("./index.ts")).findCommand("open")?.implemented === true;
    return await watchRun(io, { task, name: name ?? "the task", json, noColor: wait.noColor, openListed });
  }
  // Under `--watch --json` every stdout line is a watch line, so a launch that never reached the
  // timeline ends with a schema-valid outcome instead of the one-object result.
  const stopped = (outcome: Extract<RunWatchLine, { line: "outcome" }>["outcome"], reason?: string) => {
    if (!json || !wait.watch) return false;
    emitJson(io, { line: "outcome", outcome, ...(name ? { name } : {}), taskId: task.id, ...(reason ? { reason } : {}) } satisfies RunWatchLine);
    return true;
  };
  if (status?.outcome === "running") {
    if (json) {
      emitJson(io, result("running"));
      return 0;
    }
    io.stdout(summaryLines(plan, task, false, wait.prompt).join("\n") + "\n");
    const steps = await nextSteps(name);
    if (steps.length > 0) io.stdout(`\nNext: ${steps.join(", ")}\n`);
    return 0;
  }
  if (status?.outcome === "finished") {
    // It launched and has already ended: a success, and nothing for a script to submit again.
    if (json) {
      emitJson(io, result("finished"));
      return 0;
    }
    io.stdout(summaryLines(plan, task, false, wait.prompt).join("\n") + `\n${name ?? "The task"} has already finished\n`);
    return 0;
  }
  if (status?.outcome === "refused") {
    const reason = status.reason ?? "the dispatch was refused";
    if (!stopped("refused", reason) && json) emitJson(io, result("refused", { reason }));
    io.stderr(`mctl run: ${printable(reason)}\n${name ?? "The task"} is ${state}. Nothing is running for it\n`);
    return 1;
  }
  const step = status?.step;
  if (interrupted) {
    if (!stopped("detached") && json) emitJson(io, result("starting", step ? { step } : {}));
    io.stderr(`mctl run: detached. ${name ?? "The task"} keeps starting. Check it with \`mctl ls\`\n`);
    return 130;
  }
  if (!stopped("starting", `not confirmed running within ${wait.waitSeconds}s`) && json) emitJson(io, result("starting", step ? { step } : {}));
  io.stderr(
    `mctl run: ${name ?? "The task"} is still starting after ${wait.waitSeconds}s${step ? ` (${RUN_STEP_LABELS[step]})` : ""}. ` +
      "It keeps starting in the background. Check it with `mctl ls`, or wait longer next time with --timeout\n",
  );
  return 3;
}
