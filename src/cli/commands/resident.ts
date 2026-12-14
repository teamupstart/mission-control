import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AGENT_IDENTITY } from "../../shared/agent.ts";
import {
  ResidentProfileCreatedSchema,
  ResidentProfileDefaultsAnswerSchema,
  type ResidentProfileDefaultsAnswer,
} from "../../shared/home-dispatch-resident-profiles.ts";
import { residentCadenceLabel, residentLoops, type ResidentProfile } from "../../shared/residents.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { postDaemon, readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { emitJson, usageError } from "../present/output.ts";
import { bold, colorFor, needsYouAccent } from "../present/style.ts";
import { nearest } from "../present/suggest.ts";
import {
  failNamed,
  readCatalog,
  resolveEffort,
  resolveModel,
  resolvePersona,
  resolveProvider,
  resolveRepo,
  type Named,
} from "../resolve/named.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl resident`: author a resident profile without leaving the terminal. `create` sends only the
// fields the person set. The daemon applies its own defaults for the rest (the dashboard's create,
// in process), so this file holds no default and no rule beyond reading what was typed.

/** Long enough for a loaded machine, short enough that a stopped daemon is reported, not waited on. */
export const RESIDENT_TIMEOUT_MS = 8000;

/** What a cancelled prompt or picker exits with. */
const CANCELLED = 130;

const CREATE_USAGE =
  "mctl resident create [name] [--description <text>] [--persona <name>] [--instructions-file <path|->] [--mode loop|on-call] [--agent <provider>] [--model <model>] [--effort <level>] [--repo <name|path>]... [--cadence <90s|5m|2h>] [--max-iterations <n>] [--max-spend <usd>] [--control-sessions] [--json] [--no-color]";

const CREATE_SPECS: readonly FlagSpec[] = [
  { name: "description", takesValue: true },
  { name: "persona", takesValue: true },
  { name: "instructions-file", takesValue: true },
  { name: "mode", takesValue: true },
  { name: "agent", takesValue: true },
  { name: "model", takesValue: true },
  { name: "effort", takesValue: true },
  { name: "repo", takesValue: true, repeatable: true },
  { name: "cadence", takesValue: true },
  { name: "max-iterations", takesValue: true },
  { name: "max-spend", takesValue: true },
  { name: "control-sessions", takesValue: false },
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

const MODE_CHOICES: readonly Choice<"loop" | "on-call">[] = [
  { slug: "loop", label: "Loop" },
  { slug: "on-call", label: "On call" },
];

/** The subcommands of `mctl resident`, in help order. A later task replaces a stub and flips `implemented`. */
interface ResidentSubcommand {
  name: string;
  summary: string;
  usage: string;
  implemented: boolean;
  run: (args: readonly string[], io: CliIo) => Promise<number>;
}

const SUBCOMMANDS: readonly ResidentSubcommand[] = [
  {
    name: "create",
    summary: "Write a new resident profile",
    usage: CREATE_USAGE,
    implemented: true,
    run: (args, io) => create(args, io),
  },
  {
    name: "start",
    summary: "Launch a resident from its profile",
    usage: "mctl resident start <name> [--control-sessions]",
    implemented: false,
    run: async (_args, io) => {
      io.stderr("mctl resident start: not implemented\n");
      return 1;
    },
  },
];

const listedSubcommands = (): readonly ResidentSubcommand[] => SUBCOMMANDS.filter((s) => s.implemented);

const USAGE = "mctl resident <subcommand> [args]";

/** The subcommands as help lists them: one line each, from the one table above. */
function usageText(): string {
  const listed = listedSubcommands();
  const width = Math.max(0, ...listed.map((s) => s.name.length));
  return `usage: ${USAGE}\n\nsubcommands:\n${listed.map((s) => `  ${s.name.padEnd(width)}  ${s.summary}`).join("\n")}\n`;
}

/** The usage lines of the listed subcommands: the command's own `usage`, so it follows the table. */
function usageLines(): string {
  return `${USAGE}\n       ${listedSubcommands().map((s) => s.usage).join("\n       ")}`;
}

/**
 * Whether `mctl` lists a command right now, answered from the one place that owns each list: this
 * file's table for a resident subcommand, the command registry for anything else. Hints ask it, so
 * one never names a command that is not there yet and appears the moment its task lands. The
 * registry imports this file, so it is loaded when asked for and not at the top.
 */
async function isListed(path: readonly [string] | readonly ["resident", string]): Promise<boolean> {
  if (path.length === 2) return listedSubcommands().some((s) => s.name === path[1]);
  const { findCommand } = await import("./index.ts");
  return findCommand(path[0])?.implemented === true;
}

/** A name as a shell would need it written, so a hint can be pasted. */
function shellWord(name: string): string {
  return /^[A-Za-z0-9._@%+=:,/-]+$/.test(name) ? name : `"${name.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** `90s`, `5m` or `2h` as seconds, or null when it is not that shape. A bare number has no unit and is refused. */
export function parseCadence(input: string): number | null {
  const match = /^(\d+)\s*([smh])$/i.exec(input.trim());
  if (!match) return null;
  const unit = { s: 1, m: 60, h: 3600 }[match[2]!.toLowerCase() as "s" | "m" | "h"];
  return Number(match[1]) * unit;
}

/** Whether this process may prompt: both ends are terminals and the process supplied the prompts. */
function canPrompt(io: CliIo): boolean {
  return io.stdinIsTty && io.stdoutIsTty === true && io.ask !== undefined && io.pick !== undefined;
}

type Reading<T> = { ok: true; value: T } | { ok: false; code: number };

const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

/** What the person gave as the role, besides a Persona: where the instructions came from. */
async function readInstructions(io: CliIo, input: string): Promise<Reading<string>> {
  if (input === "-") {
    if (io.stdinIsTty || io.readStdin === undefined) {
      usageError(io, "resident create", "--instructions-file - reads stdin, and stdin is a terminal. Pipe the instructions in, or name a file", CREATE_USAGE);
      return { ok: false, code: 2 };
    }
    return { ok: true, value: await io.readStdin() };
  }
  try {
    return { ok: true, value: await readFile(resolve(io.cwd, input), "utf8") };
  } catch {
    usageError(io, "resident create", `cannot read the instructions file ${input}`, CREATE_USAGE);
    return { ok: false, code: 2 };
  }
}

function fail(io: CliIo, named: Extract<Named<unknown>, { ok: false }>): { ok: false; code: number } {
  return { ok: false, code: failNamed(io, "resident create", CREATE_USAGE, named) };
}

/**
 * The dashboard's reason in words. A body the schema refused arrives as the schema's issue list
 * (JSON text); each issue becomes `path: message`. Anything else is already words.
 */
export function refusalReason(error: string): string {
  try {
    const issues: unknown = JSON.parse(error);
    if (Array.isArray(issues)) {
      const lines = issues.flatMap((issue: { message?: unknown; path?: unknown } | null) => {
        if (typeof issue?.message !== "string") return [];
        const path = Array.isArray(issue.path) ? issue.path.filter((part) => part !== "settings").join(".") : "";
        return [path === "" ? issue.message : `${path}: ${issue.message}`];
      });
      if (lines.length > 0) return lines.join("; ");
    }
  } catch {
    // Not JSON: the reason is already words.
  }
  return error;
}

/** The request's `settings`: only what the person set. Every field left out takes the daemon's default. */
interface Settings {
  identity: { name: string; description?: string };
  persona?: { personaId: string };
  instructions?: { markdown: string };
  execution?: { agent?: string; model?: string; effort?: string };
  workspace?: { defaultRepoRoot: string; additionalRepoRoots: string[] };
  authority?: { controlOtherSessions: true };
  loop?: { enabled?: boolean; delaySeconds?: number; iterationCap?: number; spendCapUsd?: number };
}

async function create(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(argv, CREATE_SPECS);
  if (!parsed.ok) return usageError(io, "resident create", parsed.message, CREATE_USAGE);
  const { flags, values, positionals } = parsed.args;
  const first = (name: string): string | undefined => values.get(name)?.[0];
  if (positionals.length > 1) return usageError(io, "resident create", `unexpected argument ${positionals[1]}`, CREATE_USAGE);

  // What needs no daemon: the shape of each value.
  let mode: "loop" | "on-call" | undefined;
  if (first("mode") !== undefined) {
    const match = matchChoice("mode", first("mode")!, MODE_CHOICES);
    if (!match.ok) return usageError(io, "resident create", match.message, CREATE_USAGE);
    mode = match.slug;
  }
  const cadenceInput = first("cadence");
  const cadence = cadenceInput === undefined ? undefined : parseCadence(cadenceInput);
  if (cadence === null) {
    return usageError(io, "resident create", `--cadence ${cadenceInput} is not a duration. Give a number and a unit, such as 90s, 5m or 2h`, CREATE_USAGE);
  }
  const iterationsInput = first("max-iterations");
  const iterations = iterationsInput === undefined ? undefined : /^\d+$/.test(iterationsInput) ? Number(iterationsInput) : null;
  if (iterations === null) return usageError(io, "resident create", `--max-iterations ${iterationsInput} is not a whole number`, CREATE_USAGE);
  const spendInput = first("max-spend");
  const spend = spendInput === undefined ? undefined : /^\$?\d+(\.\d+)?$/.test(spendInput) ? Number(spendInput.replace("$", "")) : null;
  if (spend === null) return usageError(io, "resident create", `--max-spend ${spendInput} is not an amount in dollars`, CREATE_USAGE);

  // The first daemon read both answers the defaults a later check compares with and tells a daemon
  // with headless mode off, as every command does, before any prompt is drawn.
  const defaultsReading = await readDaemon(io, "/dispatch/residents/profile-defaults", RESIDENT_TIMEOUT_MS);
  if (!defaultsReading.ok) {
    io.stderr(`mctl resident create: ${defaultsReading.problem}\n`);
    return 1;
  }
  const defaultsParsed = ResidentProfileDefaultsAnswerSchema.safeParse(defaultsReading.body);
  if (!defaultsParsed.success) {
    io.stderr(`mctl resident create: ${UNREADABLE_ANSWER_PROBLEM}\n`);
    return 1;
  }
  const { defaults } = defaultsParsed.data;

  // Named options, each against the daemon's own catalog.
  let providerSlug: string = defaults.execution.agent;
  if (first("agent") !== undefined) {
    const provider = await resolveProvider(io, first("agent")!);
    if (!provider.ok) return fail(io, provider).code;
    providerSlug = provider.value.slug;
  }
  let model: string | undefined;
  if (first("model") !== undefined) {
    const found = await resolveModel(io, first("model")!, providerSlug);
    if (!found.ok) return fail(io, found).code;
    model = found.value.slug;
  }
  let effort: string | undefined;
  if (first("effort") !== undefined) {
    const found = await resolveEffort(io, first("effort")!, providerSlug);
    if (!found.ok) return fail(io, found).code;
    effort = found.value.slug;
  }
  let personaId: string | undefined;
  if (first("persona") !== undefined) {
    const found = await resolvePersona(io, first("persona")!);
    if (!found.ok) return fail(io, found).code;
    personaId = found.value.id;
  }
  const repoPaths: string[] = [];
  for (const input of values.get("repo") ?? []) {
    const found = await resolveRepo(io, input);
    if (!found.ok) return fail(io, found).code;
    repoPaths.push(found.value.path);
  }
  let instructions: string | undefined;
  if (first("instructions-file") !== undefined) {
    const read = await readInstructions(io, first("instructions-file")!);
    if (!read.ok) return read.code;
    instructions = read.value;
  }

  // What has no default: a name, and a role.
  const prompting = canPrompt(io);
  let name = positionals[0];
  if (name === undefined) {
    if (!prompting) {
      return usageError(io, "resident create", "missing the profile name. Give it as mctl resident create <name>", CREATE_USAGE);
    }
    const answer = await io.ask!("Name for the resident profile:");
    if (answer === null) return CANCELLED;
    name = answer.trim();
    if (name === "") return usageError(io, "resident create", "a resident needs a name", CREATE_USAGE);
  }
  if (personaId === undefined && instructions === undefined) {
    if (!prompting) {
      return usageError(io, "resident create", "a resident needs a role. Give --persona <name> or --instructions-file <path|->", CREATE_USAGE);
    }
    const role = await askRole(io);
    if (!role.ok) return role.code;
    ({ personaId, instructions } = role.value);
  }

  const settings: Settings = { identity: { name, ...(first("description") !== undefined ? { description: first("description")! } : {}) } };
  if (personaId !== undefined) settings.persona = { personaId };
  if (instructions !== undefined) settings.instructions = { markdown: instructions };
  if (first("agent") !== undefined || model !== undefined || effort !== undefined) {
    settings.execution = { ...(first("agent") !== undefined ? { agent: providerSlug } : {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
  }
  if (repoPaths.length > 0) settings.workspace = { defaultRepoRoot: repoPaths[0]!, additionalRepoRoots: repoPaths.slice(1) };
  if (flags.has("control-sessions")) settings.authority = { controlOtherSessions: true };
  if (mode !== undefined || cadence !== undefined || iterations !== undefined || spend !== undefined) {
    settings.loop = {
      ...(mode !== undefined ? { enabled: mode === "loop" } : {}),
      ...(cadence !== undefined ? { delaySeconds: cadence } : {}),
      ...(iterations !== undefined ? { iterationCap: iterations } : {}),
      ...(spend !== undefined ? { spendCapUsd: spend } : {}),
    };
  }

  const reading = await postDaemon(io, "/dispatch/residents/profiles", { settings }, RESIDENT_TIMEOUT_MS);
  if (!reading.ok) {
    // The daemon's own reason (the dashboard's) for a profile it will not save: 400 is a value to
    // change, 409 a refusal such as a name already taken.
    const reason = typeof reading.body === "object" && reading.body !== null ? (reading.body as { error?: unknown }).error : undefined;
    if ((reading.status === 400 || reading.status === 409) && typeof reason === "string") {
      io.stderr(`mctl resident create: ${refusalReason(reason)}\n`);
      return reading.status === 400 ? 2 : 1;
    }
    io.stderr(`mctl resident create: ${reading.problem}\n`);
    return 1;
  }
  const created = ResidentProfileCreatedSchema.safeParse(reading.body);
  if (!created.success) {
    io.stderr(`mctl resident create: ${UNREADABLE_ANSWER_PROBLEM}\n`);
    return 1;
  }
  const profile = created.data.profile;

  if (flags.has("json")) {
    emitJson(io, profile);
    return 0;
  }
  if (!residentLoops(profile.settings.loop) && (cadence !== undefined || iterations !== undefined || spend !== undefined)) {
    io.stderr("mctl resident create: the loop settings are saved, and apply only when the profile runs on a loop (--mode loop)\n");
  }
  io.stdout(summary(profile, defaults, {
    ...(await profileNames(io, profile)),
    color: colorFor(io, flags.has("no-color")),
    listed: { start: await isListed(["resident", "start"]), open: await isListed(["open"]) },
  }));
  return 0;
}

/** What the role prompt chose: a Persona, or instructions written in the editor. */
interface RoleChoice {
  personaId?: string;
  instructions?: string;
}

/** The role prompt: a Persona from a picker, or instructions written in the editor named by VISUAL or EDITOR. */
async function askRole(
  io: CliIo,
): Promise<Reading<RoleChoice>> {
  const personas = await readCatalog(io, "personas");
  if (!personas.ok) return fail(io, personas);
  const ways: Array<{ label: string; detail: string; run: () => Promise<Reading<RoleChoice>> }> = [];
  if (personas.value.personas.length > 0) {
    ways.push({
      label: "Choose a Persona",
      detail: "its guidance becomes the resident's standing role",
      run: async () => {
        const list = personas.value.personas;
        const index = await io.pick!("Choose a Persona", list.map((p) => ({ label: p.name, detail: p.slug })));
        if (index === null) return { ok: false, code: CANCELLED };
        const chosen = list[index]!;
        return { ok: true, value: { personaId: chosen.id } };
      },
    });
  }
  if (io.edit !== undefined) {
    ways.push({
      label: "Write instructions",
      detail: "in your editor (VISUAL or EDITOR)",
      run: async () => {
        const text = await io.edit!("");
        if (text === null || text.trim() === "") {
          io.stderr("mctl resident create: no instructions were saved, so the profile was not created\n");
          return { ok: false, code: 1 };
        }
        return { ok: true, value: { instructions: text } };
      },
    });
  }
  if (ways.length === 0) {
    io.stderr("mctl resident create: there are no Personas to choose from and no editor named by VISUAL or EDITOR. Give --instructions-file <path|->\n");
    return { ok: false, code: 2 };
  }
  const way = ways.length === 1 ? ways[0]! : ways[(await io.pick!("What gives the resident its role?", ways.map(({ label, detail }) => ({ label, detail }))) ?? -1)];
  if (way === undefined) return { ok: false, code: CANCELLED };
  return way.run();
}

/**
 * Names for the ids and paths a profile holds, read from the daemon's own catalogs, so the summary
 * is a function of the created profile and the daemon, not of what the command remembers typing.
 * A catalog that cannot be read leaves the id or path itself, which is still true.
 */
async function profileNames(io: CliIo, profile: ResidentProfile): Promise<Pick<SummaryContext, "personaNames" | "repoNames">> {
  const personaNames = new Map<string, string>();
  const repoNames = new Map<string, string>();
  if (profile.settings.persona.personaId !== "") {
    const personas = await readCatalog(io, "personas");
    if (personas.ok) for (const p of personas.value.personas) personaNames.set(p.id, p.name);
  }
  if (profile.settings.workspace.defaultRepoRoot !== null) {
    const repos = await readCatalog(io, "repos");
    if (repos.ok) for (const r of repos.value.repos) repoNames.set(r.path, r.name);
  }
  return { personaNames, repoNames };
}

interface SummaryContext {
  personaNames: ReadonlyMap<string, string>;
  repoNames: ReadonlyMap<string, string>;
  color: boolean;
  listed: { start: boolean; open: boolean };
}

function roleSource(profile: ResidentProfile, context: SummaryContext): string {
  const { personaId } = profile.settings.persona;
  const persona = personaId !== "" ? `Persona ${context.personaNames.get(personaId) ?? personaId}` : null;
  const written = profile.settings.instructions.markdown.trim() !== "" ? "profile instructions" : null;
  return [persona, written].filter((part): part is string => part !== null).join(" plus ");
}

function repoLine(profile: ResidentProfile, context: SummaryContext): string {
  const { defaultRepoRoot, additionalRepoRoots } = profile.settings.workspace;
  if (defaultRepoRoot === null) return "none (it runs in a Mission Control workspace)";
  const named = (path: string) => context.repoNames.get(path) ?? path;
  const extra = additionalRepoRoots.length > 0 ? `, with ${additionalRepoRoots.map(named).join(", ")} attached` : "";
  return `${named(defaultRepoRoot)} (default)${extra}`;
}

function loopLine(profile: ResidentProfile): string {
  const { loop } = profile.settings;
  return residentLoops(loop) ? `on, wakes every ${residentCadenceLabel(loop.delaySeconds, "long")}` : "off";
}

function capsLine(profile: ResidentProfile): string {
  const { iterationCap, spendCapUsd } = profile.settings.loop;
  const iterations = iterationCap === null ? "no iteration cap" : `${iterationCap} iterations`;
  const spend = spendCapUsd === null ? "no spend cap" : `${dollars(spendCapUsd)} spend`;
  return `${iterations}, ${spend} per rolling 24 hours${residentLoops(profile.settings.loop) ? "" : " (used when it runs on a loop)"}`;
}

/** The privileged fields the profile holds, each in plain words. They are drawn in the accent colour. */
function privileged(profile: ResidentProfile, defaults: ResidentProfileDefaultsAnswer["defaults"], listed: SummaryContext["listed"]): string[] {
  const lines: string[] = [];
  if (profile.settings.authority.controlOtherSessions) {
    const launch = listed.start
      ? "A launch grants it only with `mctl resident start --control-sessions`."
      : "A launch grants it only when you approve session control for that launch.";
    lines.push(`This profile allows control of other sessions. That saves the permission only and grants nothing to a running resident. ${launch}`);
  }
  const { spendCapUsd, iterationCap } = profile.settings.loop;
  if (spendCapUsd !== null && defaults.loop.spendCapUsd !== null && spendCapUsd > defaults.loop.spendCapUsd) {
    lines.push(`Its spend cap is raised above the default: ${dollars(spendCapUsd)} per rolling 24 hours, where the default is ${dollars(defaults.loop.spendCapUsd)}.`);
  }
  if (iterationCap !== null && defaults.loop.iterationCap !== null && iterationCap > defaults.loop.iterationCap) {
    lines.push(`Its iteration cap is raised above the default: ${iterationCap} per rolling 24 hours, where the default is ${defaults.loop.iterationCap}.`);
  }
  return lines;
}

function summary(profile: ResidentProfile, defaults: ResidentProfileDefaultsAnswer["defaults"], context: SummaryContext): string {
  const { settings } = profile;
  const agent = AGENT_IDENTITY[settings.execution.agent as keyof typeof AGENT_IDENTITY]?.label ?? settings.execution.agent;
  const model = settings.execution.model ?? "the provider's default";
  const rows: Array<[string, string]> = [
    ["Name", profile.name],
    ["Mode", residentLoops(settings.loop) ? "loop (keeps working on a cadence)" : "on call (wakes only when you talk to it)"],
    ["Role", roleSource(profile, context)],
    ["Provider", agent],
    ["Model", settings.execution.effort ? `${model}, effort ${settings.execution.effort}` : model],
    ["Repository", repoLine(profile, context)],
    ["Loop", loopLine(profile)],
    ["Caps", capsLine(profile)],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  const heading = `Created resident profile ${profile.name}`;
  const lines = [context.color ? bold(heading) : heading, ...rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`)];

  const calls = privileged(profile, defaults, context.listed);
  if (calls.length > 0) lines.push("", ...calls.map((line) => (context.color ? needsYouAccent(line) : line)));

  const word = shellWord(profile.name);
  const hints: string[] = [];
  if (context.listed.start) hints.push(`  mctl resident start ${word}`);
  if (context.listed.open) {
    hints.push(`  mctl open ${word}    edit board presence, active hours, MCP servers, compaction and voice in the dashboard`);
  }
  if (hints.length > 0) lines.push("", "Next:", ...hints);
  return `${lines.join("\n")}\n`;
}

export const command: CommandSpec = {
  name: "resident",
  summary: "Author and launch resident profiles",
  get usage() {
    return usageLines();
  },
  owner: "P10",
  implemented: true,
  run: async (argv, io) => {
    const [name, ...rest] = argv;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") {
      if (name === undefined) {
        io.stderr(usageText());
        return 2;
      }
      io.stdout(usageText());
      return 0;
    }
    const sub = listedSubcommands().find((s) => s.name === name);
    if (!sub) {
      const close = nearest(name, listedSubcommands(), (s) => [s.name]);
      io.stderr(`mctl resident: unknown subcommand ${name}${close ? `. Did you mean mctl resident ${close.name}?` : ""}\n${usageText()}`);
      return 2;
    }
    if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
      io.stdout(`usage: ${sub.usage}\n\n${sub.summary}\n`);
      return 0;
    }
    return sub.run(rest, io);
  },
};
