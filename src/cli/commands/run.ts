import { parseArgs, type FlagSpec } from "../args.ts";
import { postDaemon, readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { appendSentence, emitJson, usageError } from "../present/output.ts";
import { printable, watchRun } from "../run-watch.ts";
import type { RunWatchLine } from "../../shared/home-dispatch-run-watch.ts";
import {
  failNamed,
  readCatalog,
  resolveEffort,
  resolveModel,
  resolvePersona,
  resolveProvider,
  resolveRepo,
  resolveWorkflow,
  type Named,
} from "../resolve/named.ts";
import { resolveTarget } from "../resolve/target.ts";
import { isAbsolute, resolve as resolvePath } from "node:path";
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
import { nothingRunningLine, previewHeading, savedHeading, startedHeading, waitingHeading } from "../../shared/launcher-wording.ts";
import { PRIORITY_LABELS, TASK_KIND_INFO, TASK_PRIORITIES } from "../../shared/task.ts";
import { deriveTitle } from "../../shared/title.ts";
import { TASK_KINDS, type TaskKind, type TaskPriority } from "../../shared/types.ts";
import { editorCommand } from "../present/prompt.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl run`: creates and starts a task at once, with no confirmation. The CLI sends only what the
// operator set; the daemon (`POST /dispatch/run`) resolves every other setting the way the
// dashboard's Dispatch form does and refuses what the form would refuse, so no default or rule is
// kept here. After creating, it waits for the session to be confirmed running.

const USAGE =
  "mctl run [<prompt> | -f <file> | -] [--shelve] [--depends-on <task>]... [--priority <priority>] [--label <label>]... [--kind <kind>] [--after-work <workflow|none>] [--agent <provider>] [--model <model>] [--effort <effort>] [--repo <name|path>]... [--here] [--stream <name|id|default>] [--persona <name>] [--name <call sign>] [--session <id>] [--dry-run] [--watch] [--json] [--no-color] [--timeout <seconds>]";

const SPECS: readonly FlagSpec[] = [
  { name: "file", short: "f", takesValue: true },
  { name: "kind", takesValue: true },
  { name: "after-work", takesValue: true },
  { name: "agent", takesValue: true },
  { name: "model", takesValue: true },
  { name: "effort", takesValue: true },
  { name: "repo", takesValue: true, repeatable: true },
  { name: "stream", takesValue: true },
  { name: "depends-on", takesValue: true, repeatable: true },
  { name: "priority", takesValue: true },
  { name: "label", takesValue: true, repeatable: true },
  { name: "persona", takesValue: true },
  { name: "name", takesValue: true },
  { name: "timeout", takesValue: true },
  { name: "session", takesValue: true },
  { name: "here", takesValue: false },
  { name: "shelve", takesValue: false },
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

/** The workspace repository holding the working directory, or null when it is in none. */
async function hereRepo(io: CliIo): Promise<Named<{ path: string } | null>> {
  const catalog = await readCatalog(io, "repos");
  if (!catalog.ok) return catalog;
  const here = catalog.value.repos.find((repo) => repo.default);
  return { ok: true, value: here ? { path: here.path } : null };
}

const NOT_IN_REPO = (cwd: string): string =>
  `${cwd} is not inside a workspace repository. Name one with --repo <name|path>; \`mctl get repos\` lists them`;

interface RunRepos {
  path: string;
  attached: string[];
}

/**
 * The repositories to run in. The first `--repo`, or the repository holding the working directory
 * when `--here` is given, is primary; every other one is attached. With neither flag the primary is
 * the repository holding the working directory, else a picker on a terminal.
 */
async function resolveRunRepos(io: CliIo, flags: readonly string[], here: boolean): Promise<Named<RunRepos> | { ok: false; code: 130 }> {
  const named: string[] = [];
  for (const flag of flags) {
    const repo = await resolveRepo(io, flag);
    if (!repo.ok) return repo;
    if (named.includes(repo.value.path)) return { ok: false, code: 2, message: `--repo ${flag} names ${repo.value.label}, which is already named` };
    named.push(repo.value.path);
  }
  if (here) {
    const holder = await hereRepo(io);
    if (!holder.ok) return holder;
    if (holder.value === null) return { ok: false, code: 2, message: NOT_IN_REPO(io.cwd) };
    if (named.includes(holder.value.path)) return { ok: false, code: 2, message: `--here is ${holder.value.path}, which --repo also names` };
    return { ok: true, value: { path: holder.value.path, attached: named } };
  }
  if (named.length > 0) return { ok: true, value: { path: named[0]!, attached: named.slice(1) } };

  const holder = await hereRepo(io);
  if (!holder.ok) return holder;
  if (holder.value) return { ok: true, value: { path: holder.value.path, attached: [] } };
  const interactive = io.stdinIsTty && io.stdoutIsTty === true && io.pick !== undefined;
  if (!interactive) return { ok: false, code: 2, message: NOT_IN_REPO(io.cwd) };
  const catalog = await readCatalog(io, "repos");
  if (!catalog.ok) return catalog;
  if (catalog.value.repos.length === 0) {
    return { ok: false, code: 1, message: "Mission Control has no workspace repositories to run in" };
  }
  const index = await io.pick!("Which repository is this for?", catalog.value.repos.map((repo) => ({ label: repo.name, detail: repo.path })));
  if (index === null) return { ok: false, code: 130 };
  return { ok: true, value: { path: catalog.value.repos[index]!.path, attached: [] } };
}

/** One shell word: left bare when it is plainly safe, else single-quoted, so a path with spaces stays one argument. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.:@%+=,~-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}

const mark = (setting: { label: string; default: boolean }): string => (setting.default ? `${setting.label} (default)` : setting.label);

/** What the daemon said about the task beyond the form's settings. */
export interface RunOutcomeNotes {
  /** The task was saved to the backlog (or, for a preview, would be). */
  shelved?: boolean;
  /** The tasks the new task still waits on. */
  waitingOn?: ReadonlyArray<{ id: string; name: string }>;
}

const namesOf = (list: ReadonlyArray<{ name: string }>): string => list.map((entry) => entry.name).join(", ");

/** The summary, one setting a line, each marked when nobody chose it. */
export function summaryLines(plan: RunPlan, task: RunTask | undefined, preview: boolean, prompt: string, notes: RunOutcomeNotes = {}): string[] {
  const where = task?.branch ? `${plan.repo.name} @ ${task.branch}` : plan.repo.name;
  const title = task?.title ?? deriveTitle(prompt);
  let heading: string;
  // With dependencies the daemon decides at creation whether the task waits, so a preview does not predict a start.
  const verb = notes.shelved ? "save to the backlog" : plan.dependsOn?.length ? "create" : "start";
  if (preview) heading = previewHeading(verb, title);
  else if (notes.shelved) heading = savedHeading(title, task?.callSign);
  else if (notes.waitingOn?.length) heading = waitingHeading(title, namesOf(notes.waitingOn), task?.callSign);
  else heading = startedHeading(title, task?.callSign);
  const lines = [heading, `  kind        ${mark(plan.kind)}`, `  repository  ${where}`];
  if (plan.attached?.length) lines.push(`  also in     ${namesOf(plan.attached)}`);
  if (plan.workStream) lines.push(`  work stream ${mark(plan.workStream)}`);
  lines.push(`  after work  ${mark(plan.afterWork)}`, `  provider    ${mark(plan.provider)}`, `  model       ${mark(plan.model)}`, `  effort      ${mark(plan.effort)}`);
  if (plan.persona) lines.push(`  persona     ${plan.persona.label}`);
  if (plan.priority) lines.push(`  priority    ${plan.priority.label}`);
  if (plan.labels?.length) lines.push(`  labels      ${plan.labels.join(", ")}`);
  if (plan.callSign && !task?.callSign) lines.push(`  call sign   ${plan.callSign}`);
  if (preview && plan.dependsOn?.length) lines.push(`  depends on  ${namesOf(plan.dependsOn)}`);
  return lines;
}

/** The comment lines the editor opens with; they are removed from what the person saves. */
const EDITOR_TEMPLATE = [
  "",
  "# Describe the task above. Lines that start with # are removed, as in a git commit message.",
  "# An empty description aborts: nothing is created.",
  "",
].join("\n");

/** What an editor session saved, without its comment lines or the blank lines around the rest. */
export function stripComments(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
}

/** A prompt in hand, the editor to open for one (after the names are checked), or the exit code to stop with. */
type PromptRead = { ok: true; prompt: string } | { ok: true; editor: string } | { ok: false; code: 1 | 2 };

/**
 * The task's description: the positional prompt, `-f <file>`, or `-` for piped stdin; with none, an
 * editor on a terminal. More than one source is a usage error. A file or stdin is sent as it is, so
 * the description equals the input; only an empty one is refused.
 */
async function readPrompt(io: CliIo, positionals: readonly string[], file: string | undefined): Promise<PromptRead> {
  const dash = positionals.includes("-");
  const typed = positionals.filter((word) => word !== "-");
  const refuse = (message: string): PromptRead => {
    usageError(io, "run", message, USAGE);
    return { ok: false, code: 2 };
  };
  if (typed.length > 1) return refuse(`unexpected argument ${typed[1]}. Quote the prompt so it is one argument`);
  const given = [typed.length > 0 ? "the <prompt> argument" : null, file !== undefined ? "-f <file>" : null, dash ? "-" : null].filter((source) => source !== null);
  if (given.length > 1) return refuse(`give the prompt one way only, not ${given.join(" and ")}`);

  if (typed.length === 1) {
    const prompt = typed[0]!.trim();
    return prompt === "" ? refuse("missing <prompt>. Say what the task should do") : { ok: true, prompt };
  }
  if (file !== undefined) {
    if (!io.readFile) return refuse("this mctl cannot read a file here");
    let text: string;
    try {
      text = await io.readFile(isAbsolute(file) ? file : resolvePath(io.cwd, file));
    } catch (error) {
      return refuse(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return text.trim() === "" ? refuse(`${file} is empty. Say what the task should do`) : { ok: true, prompt: text };
  }
  if (dash) {
    if (io.stdinIsTty) return refuse("`-` reads the prompt from piped stdin, but stdin is a terminal. Pipe it in, or give the prompt as an argument");
    if (!io.readStdin) return refuse("this mctl cannot read stdin here");
    const text = await io.readStdin();
    return text.trim() === "" ? refuse("stdin is empty. Say what the task should do") : { ok: true, prompt: text };
  }

  if (!(io.stdinIsTty && io.stdoutIsTty === true)) return refuse("missing <prompt>. Give it as an argument, with -f <file>, or with - to read stdin");
  const editor = editorCommand(io.env);
  if (editor === null || !io.edit) return refuse("missing <prompt>. Give it as an argument, or set VISUAL or EDITOR to write it in an editor");
  return { ok: true, editor };
}

/** Opens the editor on the template and answers what was saved, or the exit code of an aborted one. */
async function editPrompt(io: CliIo, editor: string): Promise<{ ok: true; prompt: string } | { ok: false; code: 1 }> {
  const saved = await io.edit!(EDITOR_TEMPLATE);
  if (saved === null) {
    io.stderr(`mctl run: the editor (${editor}) did not finish cleanly. Nothing was created\n`);
    return { ok: false, code: 1 };
  }
  const prompt = stripComments(saved);
  if (prompt === "") {
    io.stderr("mctl run: the description is empty, so nothing was created\n");
    return { ok: false, code: 1 };
  }
  return { ok: true, prompt };
}

/** A priority by slug or display name, from the dashboard's own values. */
function resolvePriority(input: string): Named<{ slug: TaskPriority }> {
  const choices: Choice[] = TASK_PRIORITIES.map((slug) => ({ slug, label: PRIORITY_LABELS[slug] }));
  const match = matchChoice("priority", input, choices);
  return match.ok ? { ok: true, value: { slug: match.slug as TaskPriority } } : { ok: false, message: match.message, code: 2 };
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
  completion: { flags: SPECS },
  owner: "P13",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const session: Submission = { fromEditor: false, prompt: "", accepted: false };
    const code = await runCommand(argv, io, session);
    // A description written in the editor outlives a refusal, so the person can retry with `-f`.
    if (session.fromEditor && !session.accepted && io.saveDraft) {
      const kept = await io.saveDraft(session.prompt);
      if (kept !== null) io.stderr(`mctl run: your description is kept at ${kept}. Retry with -f ${kept}\n`);
    }
    return code;
  },
};

/** What the editor produced and whether the daemon took the task, so a refused draft is kept. */
interface Submission {
  /** True when the description came from the editor, the only source a person cannot retype from a file. */
  fromEditor: boolean;
  /** The description that was submitted: the editor's text without its comment lines. */
  prompt: string;
  /** True once the daemon answered without refusing, a dry run included. A refusal leaves it false. */
  accepted: boolean;
}

async function runCommand(argv: readonly string[], io: CliIo, session: Submission): Promise<number> {
  {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "run", parsed.message, USAGE);
    const { flags, values, positionals } = parsed.args;
    const json = flags.has("json");
    const dryRun = flags.has("dry-run");
    const watch = flags.has("watch") && !dryRun;
    const source = await readPrompt(io, positionals, values.get("file")?.[0]);
    if (!source.ok) return source.code;
    let waitSeconds = DEFAULT_WAIT_SECONDS;
    const timeoutFlag = values.get("timeout")?.[0];
    if (timeoutFlag !== undefined) {
      const seconds = parseTimeout(timeoutFlag);
      if (seconds === null) return usageError(io, "run", `--timeout ${timeoutFlag} is not a number of seconds from 1 to ${MAX_WAIT_SECONDS} (90, 90s or 2m)`, USAGE);
      waitSeconds = seconds;
    }

    // Names first, all of them, so a typo is reported before the daemon is asked to create anything.
    const request: RunRequest = { prompt: "sending", repo: "" };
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

    const priorityInput = values.get("priority")?.[0];
    if (priorityInput !== undefined) {
      const priority = resolvePriority(priorityInput);
      if (!priority.ok) return stop(priority);
      request.priority = priority.value.slug;
    }
    const labels = values.get("label");
    if (labels) request.labels = [...labels];
    const personaInput = values.get("persona")?.[0];
    if (personaInput !== undefined) {
      const persona = await resolvePersona(io, personaInput);
      if (!persona.ok) return stop(persona);
      request.personaId = persona.value.id;
    }
    const callSign = values.get("name")?.[0];
    if (callSign !== undefined) request.callSign = callSign;
    const streamInput = values.get("stream")?.[0];
    if (streamInput !== undefined) {
      if (streamInput.trim() === "") return usageError(io, "run", "--stream needs a work stream name, id, or default", USAGE);
      request.workStream = streamInput.trim();
    }

    const dependsOn: string[] = [];
    for (const input of values.get("depends-on") ?? []) {
      const target = await resolveTarget(
        io,
        {
          command: "run",
          usage: USAGE,
          argument: "--depends-on <task>",
          noun: "task",
          tasks: true,
          eligible: (row) => row.taskId !== undefined,
          refusal: () => "is not a task, so nothing can wait on it",
        },
        input,
      );
      if (!target.ok) return target.code;
      const id = target.row.taskId!;
      if (!dependsOn.includes(id)) dependsOn.push(id);
    }
    if (dependsOn.length > 0) request.dependsOn = dependsOn;

    const repos = await resolveRunRepos(io, values.get("repo") ?? [], flags.has("here"));
    if (!repos.ok) {
      if (repos.code === 130) {
        io.stderr("mctl run: cancelled\n");
        return 130;
      }
      return stop(repos as Extract<Named<unknown>, { ok: false }>);
    }
    request.repo = repos.value.path;
    if (repos.value.attached.length > 0) request.attach = repos.value.attached;
    const sessionId = values.get("session")?.[0]?.trim();
    if (sessionId !== undefined) {
      if (sessionId === "") return usageError(io, "run", "--session needs the id of the Claude Code session that is asking", USAGE);
      request.sessionId = sessionId;
    }
    if (flags.has("shelve")) request.shelve = true;
    if (dryRun) request.dryRun = true;

    // The editor opens last, so a mistyped name never costs the person a description they wrote.
    let prompt: string;
    if ("editor" in source) {
      const edited = await editPrompt(io, source.editor);
      if (!edited.ok) return edited.code;
      prompt = edited.prompt;
      session.fromEditor = true;
      session.prompt = edited.prompt;
    } else {
      prompt = source.prompt;
    }
    request.prompt = prompt;

    const sent = await postDaemon(io, "/dispatch/run", request, RUN_TIMEOUT_MS);
    if (!sent.ok) {
      const refusal = RunRefusalSchema.safeParse(sent.body);
      if (!refusal.success) {
        // With no answer the task may exist, and the request has no idempotency key: a retry hint could create a second one.
        if (sent.status === null) session.accepted = true;
        const problem = sent.status === null
          ? appendSentence(sent.problem, "The task may have been created; run `mctl ls` to check")
          : sent.problem;
        io.stderr(`mctl run: ${problem}\n`);
        return 1;
      }
      const { error, code, fix } = refusal.data;
      // A script that asked for JSON gets the refusal as its one object, with the exit code unchanged.
      // Under --watch no task exists to watch, so the watch stream stays empty: the reason is on stderr.
      if (json && !watch) emitJson(io, { outcome: "refused", reason: error, ...(fix ? { fix } : {}) } satisfies RunResult);
      if (code === "invalid") return usageError(io, "run", appendSentence(error, "Nothing was created"), USAGE);
      const reason = fix ? appendSentence(error, `Fix it with \`mctl trust grant ${shellQuote(request.repo)}\``) : error;
      io.stderr(`mctl run: ${appendSentence(reason, "Nothing was created")}\n`);
      return 1;
    }
    const answer = RunAnswerSchema.safeParse(sent.body);
    if (!answer.success) {
      // The daemon said yes but the body cannot be read: the task may exist, so no draft retry hint that could duplicate it.
      session.accepted = true;
      io.stderr(`mctl run: ${UNREADABLE_ANSWER_PROBLEM}\n`);
      return 1;
    }
    // The daemon answered without refusing, a preview included: there is nothing to retry, so no draft is kept.
    session.accepted = true;
    const { plan, task, preview, shelved, waitingOn } = answer.data;
    if (preview || !task) {
      if (json) emitJson(io, { outcome: "preview", plan } satisfies RunResult);
      else io.stdout(summaryLines(plan, undefined, true, prompt, { shelved: request.shelve === true }).join("\n") + "\n");
      return 0;
    }
    // Saved to the backlog, or waiting on another task: nothing launches now, so there is nothing to wait for.
    if (shelved === true || (waitingOn?.length ?? 0) > 0) {
      const notes: RunOutcomeNotes = { ...(shelved === true ? { shelved: true } : {}), ...(waitingOn?.length ? { waitingOn } : {}) };
      const name = nameOf(task);
      if (json) {
        emitJson(io, { outcome: shelved === true ? "saved" : "waiting", ...(name ? { name } : {}), task, plan, ...(waitingOn?.length ? { waitingOn } : {}) } satisfies RunResult);
        return 0;
      }
      io.stdout(summaryLines(plan, task, false, prompt, notes).join("\n") + "\n");
      const steps = await nextSteps(name);
      if (steps.length > 0) io.stdout(`\nNext: ${steps.join(", ")}\n`);
      return 0;
    }

    return await waitForRunning(io, { plan, task, prompt, json, waitSeconds, watch, noColor: flags.has("no-color") });
  }
}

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
  // Ctrl-C cancels the request in flight, not just the wait for it.
  const inFlight = new AbortController();
  const stopListening = io.onInterrupt?.(() => { interrupted = true; inFlight.abort(); wake?.(); });

  let task = wait.task;
  let status: RunStatus | null = null;
  /** Why the latest status read failed, until one succeeds again. */
  let readProblem: string | null = null;
  let frame = 0;
  let drew = false;
  const clearSpinner = () => {
    if (drew) io.stderr("\r\x1b[K");
    drew = false;
  };
  try {
    for (;;) {
      // A read never outlives the wait: it is bounded by what is left of it, and Ctrl-C abandons it.
      const readStart = clock();
      const left = Math.max(deadline - readStart, 1);
      const read = readDaemon(io, `/dispatch/runs/${encodeURIComponent(task.id)}`, Math.min(STATUS_TIMEOUT_MS, left), inFlight.signal);
      const reading = await Promise.race([read, interrupt.then(() => null)]);
      // Detached, or the wait ran out while the read was out: that answer belongs to a wait that is over.
      if (reading === null || interrupted || clock() > deadline) break;
      if (reading.ok) {
        const parsedStatus = RunStatusSchema.safeParse(reading.body);
        if (parsedStatus.success) {
          readProblem = null;
          status = parsedStatus.data;
          task = parsedStatus.data.task;
          if (status.outcome !== "starting") break;
        } else {
          readProblem = UNREADABLE_ANSWER_PROBLEM;
        }
      } else if (reading.status === 404) {
        clearSpinner();
        // Headless mode turned off mid-wait is the daemon's feature gate, not a missing task: the task goes on.
        const body = reading.body as { feature?: unknown } | null;
        if (body?.feature === "headless-mode") {
          if (wait.watch && json) emitJson(io, { line: "outcome", outcome: "starting", ...(nameOf(task) ? { name: nameOf(task) } : {}), taskId: task.id, reason: reading.problem } satisfies RunWatchLine);
          else if (json) emitJson(io, { outcome: "starting", ...(nameOf(task) ? { name: nameOf(task) } : {}), task, plan } satisfies RunResult);
          const next = `${nameOf(task) ?? "The task"} was created and keeps starting`;
          io.stderr(`mctl run: ${appendSentence(reading.problem, next)}\n`);
          return 1;
        }
        // Under `--watch --json` stdout is watch lines only, so the loss ends with an outcome line.
        if (wait.watch && json) {
          emitJson(io, { line: "outcome", outcome: "stream_lost", ...(nameOf(task) ? { name: nameOf(task) } : {}), taskId: task.id, reason: "the daemon no longer has the task" } satisfies RunWatchLine);
        }
        io.stderr(`mctl run: the daemon no longer has ${nameOf(task) ?? "the task"}\n`);
        return 1;
      } else {
        // A transient failure is retried within the wait; one that lasts to the end is reported below.
        // A read that used up the time left in the wait was cut off by the deadline: that is the end of the
        // wait (exit 3), not a daemon error. One that failed sooner than that, such as a refused connection, is real.
        const cutByDeadline = left < STATUS_TIMEOUT_MS && clock() - readStart >= left - 50;
        if (!cutByDeadline) readProblem = reading.problem;
      }
      if (interrupted || clock() >= deadline) break;
      if (spin) {
        const step = status?.step ? RUN_STEP_LABELS[status.step] : "starting";
        io.stderr(`\r\x1b[K${SPINNER[frame++ % SPINNER.length]} ${nameOf(task) ?? "task"}: ${step}`);
        drew = true;
      }
      await Promise.race([sleep(POLL_MS), interrupt]);
      // The sleep may cross the deadline: stop there, never poll again on a spent budget.
      if (interrupted || clock() >= deadline) break;
    }
  } finally {
    stopListening?.();
    clearSpinner();
  }

  const name = nameOf(task);
  // Ctrl-C wins over a read problem: the operator detached, and the documented answer is exit 130 below.
  if (readProblem !== null && !interrupted && (status === null || status.outcome === "starting")) {
    // The task was accepted: a script still needs its id, so the JSON result carries it with the read failure.
    // Under `--watch --json` every stdout line is a watch line, so the failure ends with an outcome line.
    if (wait.watch && json) emitJson(io, { line: "outcome", outcome: "starting", ...(name ? { name } : {}), taskId: task.id, reason: readProblem } satisfies RunWatchLine);
    else if (json) emitJson(io, { outcome: "starting", ...(name ? { name } : {}), task, plan, reason: readProblem } satisfies RunResult);
    const next = `${name ?? "The task"} was created and may still be starting. Check it with \`mctl ls\``;
    io.stderr(`mctl run: ${appendSentence(readProblem, next)}\n`);
    return 1;
  }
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
    io.stderr(`mctl run: ${printable(reason)}\n${nothingRunningLine(name, state)}\n`);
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
