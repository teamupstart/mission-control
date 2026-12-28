import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AGENT_IDENTITY } from "../../shared/agent.ts";
import {
  CliResidentLaunchAnswerSchema,
  ResidentProfileCreatedSchema,
  ResidentProfileDefaultsAnswerSchema,
  ResidentRosterAnswerSchema,
  SESSION_CONTROL_NOT_ALLOWED,
  type CliResidentLaunchAnswer,
  type ResidentProfileDefaultsAnswer,
  type ResidentRosterEntry,
  type ResidentRosterStatus,
} from "../../shared/home-dispatch-resident-profiles.ts";
import { residentCadenceLabel, residentLoops, residentModelDisplay, type ResidentProfile } from "../../shared/residents.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import type { CompletionSpec } from "../completion/types.ts";
import { postDaemon, readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { emitJson, usageError } from "../present/output.ts";
import { startSpinner } from "../present/spinner.ts";
import { bold, colorFor, cyan, dim, green, needsYouAccent, yellow, type Style } from "../present/style.ts";
import { layoutTable, type TableColumn } from "../present/table.ts";
import { untilTime } from "../present/time.ts";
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
  "mctl resident create [name] [--description <text>] [--persona <name>] [--instructions-file <path|->] [--mode loop|on-call] [--agent <provider>] [--model <model>] [--effort <level>] [--repo <name|path>]... [--cadence <90s|5m|2h>] [--max-iterations <n>] [--max-spend <usd>] [--control-sessions] [--start] [--json] [--no-color]";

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
  { name: "start", takesValue: false },
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

const START_USAGE =
  "mctl resident start [<profile>] [--repo <name|path> | --no-repo] [--instructions-file <path|->] [--control-sessions] [--json] [--no-color]";

const START_SPECS: readonly FlagSpec[] = [
  { name: "repo", takesValue: true },
  { name: "no-repo", takesValue: false },
  { name: "instructions-file", takesValue: true },
  { name: "control-sessions", takesValue: false },
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

const LS_USAGE = "mctl resident ls [--json] [--no-color]";

const LS_SPECS: readonly FlagSpec[] = [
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
  /** What tab completion offers: the flags the subcommand parses and what its positionals take. */
  flags: readonly FlagSpec[];
  positionals?: readonly CompletionSpec[];
  values?: Readonly<Record<string, CompletionSpec>>;
  run: (args: readonly string[], io: CliIo) => Promise<number>;
}

const SUBCOMMANDS: readonly ResidentSubcommand[] = [
  {
    name: "create",
    summary: "Write a new resident profile",
    usage: CREATE_USAGE,
    implemented: true,
    flags: CREATE_SPECS,
    values: { mode: { values: MODE_CHOICES.map((c) => c.slug) } },
    run: (args, io) => create(args, io),
  },
  {
    name: "start",
    summary: "Launch a resident from its profile",
    usage: START_USAGE,
    implemented: true,
    flags: START_SPECS,
    positionals: ["profile"],
    run: (args, io) => start(args, io),
  },
  {
    name: "ls",
    summary: "List resident profiles and what each is doing",
    usage: LS_USAGE,
    implemented: true,
    flags: LS_SPECS,
    run: (args, io) => ls(args, io),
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

/** Which commands a hint may name: those `mctl` lists right now. */
interface Listed {
  start: boolean;
  open: boolean;
  /** Both `mctl complete` and `mctl kill`, which end a resident. */
  end: boolean;
}

async function listedNow(): Promise<Listed> {
  return {
    start: await isListed(["resident", "start"]),
    open: await isListed(["open"]),
    end: (await isListed(["complete"])) && (await isListed(["kill"])),
  };
}

/** The stable slug of a profile name: lower case words joined by hyphens. */
const nameSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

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
async function readInstructions(
  io: CliIo,
  input: string,
  at: { command: string; usage: string } = { command: "resident create", usage: CREATE_USAGE },
): Promise<Reading<string>> {
  if (input === "-") {
    if (io.stdinIsTty || io.readStdin === undefined) {
      usageError(io, at.command, "--instructions-file - reads stdin, and stdin is a terminal. Pipe the instructions in, or name a file", at.usage);
      return { ok: false, code: 2 };
    }
    return { ok: true, value: await io.readStdin() };
  }
  try {
    return { ok: true, value: await readFile(resolve(io.cwd, input), "utf8") };
  } catch {
    usageError(io, at.command, `cannot read the instructions file ${input}`, at.usage);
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
    const found = await resolveModel(io, first("model")!, providerSlug, { allowFamilyAliases: true });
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

  const startAfter = flags.has("start");
  if (flags.has("json") && !startAfter) {
    emitJson(io, profile);
    return 0;
  }
  if (!flags.has("json") && !residentLoops(profile.settings.loop) && (cadence !== undefined || iterations !== undefined || spend !== undefined)) {
    io.stderr("mctl resident create: the loop settings are saved, and apply only when the profile runs on a loop (--mode loop)\n");
  }
  const color = colorFor(io, flags.has("no-color"));
  const listed = await listedNow();
  const names = await profileNames(io, profile);
  if (!flags.has("json")) {
    io.stdout(summary(profile, defaults, { ...names, color, listed: startAfter ? { ...listed, start: false } : listed, startAfter }));
  }
  if (!startAfter) return 0;

  // The profile exists now, whatever the launch does. A launch that fails leaves it in place and says so.
  const allowsSessionControl = profile.settings.authority.controlOtherSessions === true;
  const launched = await launchProfile(
    io,
    { id: profile.id, name: profile.name, allowsSessionControl },
    { controlSessions: flags.has("control-sessions") },
    flags.has("json"),
  );
  if (!launched.ok && launched.code === 3) {
    // Still starting is not a failure: the first run exists, so a second start would launch another.
    io.stderr("mctl resident create: the profile " + profile.name + " was created and kept, and " + launched.message + ". Do not start it again; check it with mctl resident ls\n");
    if (flags.has("json")) emitJson(io, { created: profile, started: null, starting: true, error: launched.message });
    return 3;
  }
  if (!launched.ok) {
    io.stderr("mctl resident create: the profile " + profile.name + " was created and kept, but it did not start: " + launched.message + "\n");
    if (listed.start) io.stderr("Start it later with: mctl resident start " + shellWord(profile.name) + "\n");
    if (flags.has("json")) emitJson(io, { created: profile, started: null, error: launched.message });
    return launched.code;
  }
  if (flags.has("json")) {
    emitJson(io, { created: profile, started: launched.answer });
    return 0;
  }
  io.stdout("\n" + startSummary(launched.answer, { color, listed, profileName: profile.name, allowsSessionControl, controlRequested: flags.has("control-sessions"), repoName: undefined }));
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
  /** The profile is started next, so the summary leaves the launch to that step. */
  startAfter?: boolean;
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
function privileged(profile: ResidentProfile, defaults: ResidentProfileDefaultsAnswer["defaults"], listed: SummaryContext["listed"], startAfter: boolean): string[] {
  const lines: string[] = [];
  if (profile.settings.authority.controlOtherSessions) {
    const launch = listed.start
      ? "A launch grants it only with `mctl resident start --control-sessions`."
      : "A launch grants it only when you approve session control for that launch.";
    lines.push(
      startAfter
        ? "This profile allows control of other sessions."
        : `This profile allows control of other sessions. That saves the permission only and grants nothing to a running resident. ${launch}`,
    );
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
  const model = residentModelDisplay(settings.execution.model) ?? "the provider's default";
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

  const calls = privileged(profile, defaults, context.listed, context.startAfter === true);
  if (calls.length > 0) lines.push("", ...calls.map((line) => (context.color ? needsYouAccent(line) : line)));

  const word = shellWord(profile.name);
  const hints: string[] = [];
  if (context.listed.start) hints.push(`  mctl resident start ${word}`);
  if (context.listed.open) {
    hints.push(`  mctl open ${word}    edit board presence, active hours, MCP servers, compaction and voice in the dashboard`);
  }
  if (hints.length > 0 && context.startAfter !== true) lines.push("", "Next:", ...hints);
  return `${lines.join("\n")}\n`;
}

// ---- start ----

/**
 * How long one launch request waits for the daemon. The daemon holds a settled launch for up to its
 * own settlement wait (two minutes by default) before it answers pending, so a request is allowed
 * the whole launch wait and each one is further cut to the time left by `launchProfile`.
 */
const LAUNCH_REQUEST_TIMEOUT_MS = 120_000;
/** How long `start` keeps replaying a launch that is still starting before it stops waiting. */
const LAUNCH_WAIT_MS = 120_000;
const LAUNCH_POLL_MS = 1500;

/** The profile a launch names, as the roster or a just-created profile gives it. */
interface LaunchTarget {
  id: string;
  name: string;
  allowsSessionControl: boolean;
}

/** `code` is 1 for a refusal and 3, as for `mctl run`, when the resident is still starting after the wait. */
type Launched = { ok: true; answer: CliResidentLaunchAnswer } | { ok: false; message: string; code: 1 | 3 };

/**
 * Launches a profile the way the dashboard does and waits until the resident is running or refused.
 * The daemon pins the profile's current revision and fills the repository from the profile unless a
 * flag named one. `controlSessions` is sent only when the person passed `--control-sessions`: it is
 * never implied by a default, a config value or an environment variable. A profile that does not
 * allow it is refused here, and by the daemon, before any launch request is sent.
 */
async function launchProfile(
  io: CliIo,
  target: LaunchTarget,
  request: { repoRoot?: string | null; instructions?: string; controlSessions: boolean },
  json: boolean,
): Promise<Launched> {
  if (request.controlSessions && !target.allowsSessionControl) return { ok: false, message: SESSION_CONTROL_NOT_ALLOWED, code: 1 };
  const requestId = "mctl-resident-" + randomUUID();
  const path = "/dispatch/residents/profiles/" + encodeURIComponent(target.id) + "/launch";
  const body = {
    requestId,
    ...(request.repoRoot !== undefined ? { repoRoot: request.repoRoot } : {}),
    ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
    controlSessions: request.controlSessions,
  };
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const began = now();
  const spinner = startSpinner(io, "Starting " + target.name, json);
  try {
    const stillStarting = (): Launched => ({
      ok: false,
      message: target.name + " is still starting after " + Math.round(LAUNCH_WAIT_MS / 1000) + " seconds",
      code: 3,
    });
    for (;;) {
      // Replaying the same request id reads the same launch, so a slow start is waited on, never repeated.
      // Each request is bounded by what is left of the wait, and none is sent once it has run out.
      const left = LAUNCH_WAIT_MS - (now() - began);
      if (left <= 0) return stillStarting();
      const reading = await postDaemon(io, path, body, Math.max(1, Math.min(LAUNCH_REQUEST_TIMEOUT_MS, left)));
      if (!reading.ok && reading.status === null) {
        // A request cut off by the deadline itself is the wait running out, not a lost answer.
        if (now() - began >= LAUNCH_WAIT_MS) return stillStarting();
        // No HTTP answer: the daemon may have started the launch, so this is unknown, never a refusal.
        return { ok: false, message: "its launch could not be confirmed (" + reading.problem + ")", code: 3 };
      }
      if (!reading.ok) {
        const reason = typeof reading.body === "object" && reading.body !== null ? (reading.body as { error?: unknown }).error : undefined;
        return { ok: false, message: typeof reason === "string" ? refusalReason(reason) : reading.problem, code: 1 };
      }
      const answer = CliResidentLaunchAnswerSchema.safeParse(reading.body);
      if (!answer.success) return { ok: false, message: UNREADABLE_ANSWER_PROBLEM, code: 1 };
      if (answer.data.state === "launched") return { ok: true, answer: answer.data };
      if (answer.data.state === "failed") return { ok: false, message: answer.data.error ?? "the launch failed", code: 1 };
      const remaining = LAUNCH_WAIT_MS - (now() - began);
      if (remaining <= 0) return stillStarting();
      await sleep(Math.min(LAUNCH_POLL_MS, remaining));
    }
  } finally {
    spinner.stop();
  }
}

interface StartSummaryContext {
  color: boolean;
  listed: Listed;
  profileName: string;
  allowsSessionControl: boolean;
  /** Whether this launch passed `--control-sessions`. */
  controlRequested: boolean;
  /** The repository's display name when the person named one. */
  repoName: string | undefined;
}

function startSummary(answer: CliResidentLaunchAnswer, context: StartSummaryContext): string {
  const who = answer.callSign ? answer.profileName + " (" + answer.callSign + ")" : answer.profileName;
  const repository =
    answer.repository === null ? "none (a private working directory)" : context.repoName ? context.repoName + " (" + answer.repository + ")" : answer.repository;
  const rows: Array<[string, string]> = [
    ["Profile", answer.profileName + ", revision " + answer.revision],
    ["Mode", answer.mode === "loop" ? "loop (keeps working on a cadence)" : "on call (wakes only when you talk to it)"],
    ["Repository", repository],
    [
      "Session control",
      answer.controlSessions
        ? "on, granted by --control-sessions on this launch"
        : answer.controlPending
          ? "granted by --control-sessions, not applied yet (it applies once the session is ready)"
          : "off",
    ],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  const heading = "Started resident " + who;
  const lines = [context.color ? bold(heading) : heading, ...rows.map(([label, value]) => "  " + label.padEnd(width) + "  " + value)];
  if (answer.controlSessions) {
    const warning =
      "Session control is granted: this resident can read and steer your other live sessions for as long as this run lasts. Choose Off in its session control menu to take it back.";
    lines.push("", context.color ? needsYouAccent(warning) : warning);
  } else if (answer.controlPending) {
    lines.push("", "Session control was granted for this launch and is not active yet. Check the resident's Console band for control granted.");
  } else if (context.controlRequested) {
    lines.push("", "Session control was requested with --control-sessions, but it was not applied to this run. Check the resident's Console band.");
  } else if (context.allowsSessionControl) {
    lines.push(
      "",
      "The profile allows session control, but this launch did not grant it. Add --control-sessions to grant it: mctl resident start " +
        shellWord(context.profileName) +
        " --control-sessions",
    );
  }
  if (context.listed.end) lines.push("", "End it with `mctl complete` or `mctl kill`.");
  return lines.join("\n") + "\n";
}

async function start(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(argv, START_SPECS);
  if (!parsed.ok) return usageError(io, "resident start", parsed.message, START_USAGE);
  const { flags, values, positionals } = parsed.args;
  if (positionals.length > 1) return usageError(io, "resident start", "unexpected argument " + positionals[1], START_USAGE);
  if (flags.has("no-repo") && values.has("repo")) {
    return usageError(io, "resident start", "--repo and --no-repo cannot be combined. Name a repository, or ask for a private working directory", START_USAGE);
  }
  const json = flags.has("json");

  // The roster is the first daemon read, so a daemon with headless mode off says so before anything else.
  const reading = await readDaemon(io, "/dispatch/residents/profiles", RESIDENT_TIMEOUT_MS);
  if (!reading.ok) {
    io.stderr("mctl resident start: " + reading.problem + "\n");
    return 1;
  }
  const roster = ResidentRosterAnswerSchema.safeParse(reading.body);
  if (!roster.success) {
    io.stderr("mctl resident start: " + UNREADABLE_ANSWER_PROBLEM + "\n");
    return 1;
  }
  const profiles = roster.data.profiles;

  const input = positionals[0];
  if (input === undefined) {
    if (!canPrompt(io) || profiles.length === 0) {
      return usageError(io, "resident start", "missing the profile name. Give it as mctl resident start <name>", START_USAGE);
    }
    const index = await io.pick!(
      "Start which resident?",
      profiles.map((p) => ({ label: p.name, detail: (p.builtIn ? "built-in, " : "custom, ") + rosterStatusLabel(p.status) })),
    );
    if (index === null) return CANCELLED;
    return startProfile(io, profiles[index]!, flags, values, json);
  }
  // A full id is accepted as input; otherwise a name matches by slug or exact display name, in any case.
  const byId = profiles.find((p) => p.id === input);
  if (byId) return startProfile(io, byId, flags, values, json);
  // An exact display name wins over a slug two live names share ("Doc Gardener" and "Doc-Gardener").
  const exact = profiles.filter((p) => p.name === input);
  if (exact.length === 1) return startProfile(io, exact[0]!, flags, values, json);
  const lowered = input.toLowerCase();
  const sharing = profiles.filter((p) => nameSlug(p.name) === lowered || p.name.toLowerCase() === lowered);
  if (sharing.length > 1) {
    return usageError(
      io,
      "resident start",
      '"' + input + '" names ' + sharing.length + " resident profiles. Use the exact display name or an id: " + sharing.map((p) => p.name + " (" + p.id + ")").join(", "),
      START_USAGE,
    );
  }
  const match = matchChoice("resident profile", input, profiles.map((p) => ({ slug: nameSlug(p.name), label: p.name })), { listCommand: "mctl resident ls" });
  if (!match.ok) return usageError(io, "resident start", match.message, START_USAGE);
  return startProfile(io, profiles.find((p) => nameSlug(p.name) === match.slug && p.name === match.choice.label)!, flags, values, json);
}

async function startProfile(
  io: CliIo,
  entry: ResidentRosterEntry,
  flags: ReadonlySet<string>,
  values: ReadonlyMap<string, readonly string[]>,
  json: boolean,
): Promise<number> {
  const at = { command: "resident start", usage: START_USAGE };
  let repoRoot: string | null | undefined;
  let repoName: string | undefined;
  if (flags.has("no-repo")) repoRoot = null;
  if (values.has("repo")) {
    const found = await resolveRepo(io, values.get("repo")![0]!);
    if (!found.ok) return failNamed(io, at.command, at.usage, found);
    repoRoot = found.value.path;
    repoName = found.value.label;
  }
  let instructions: string | undefined;
  if (values.has("instructions-file")) {
    const read = await readInstructions(io, values.get("instructions-file")![0]!, at);
    if (!read.ok) return read.code;
    instructions = read.value;
  }
  const launched = await launchProfile(
    io,
    { id: entry.id, name: entry.name, allowsSessionControl: entry.allowsSessionControl },
    {
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      controlSessions: flags.has("control-sessions"),
    },
    json,
  );
  if (!launched.ok) {
    io.stderr("mctl resident start: " + launched.message + "\n");
    if (launched.code === 3) io.stderr("Check it with mctl resident ls. Starting it again could launch a second run.\n");
    return launched.code;
  }
  if (json) {
    emitJson(io, launched.answer);
    return 0;
  }
  io.stdout(
    startSummary(launched.answer, {
      color: colorFor(io, flags.has("no-color")),
      listed: await listedNow(),
      profileName: entry.name,
      allowsSessionControl: entry.allowsSessionControl,
      controlRequested: flags.has("control-sessions"),
      repoName,
    }),
  );
  return 0;
}

// ---- ls ----

const ROSTER_STATUS_LABELS: Record<ResidentRosterStatus, string> = {
  running: "running",
  "standing-by": "standing by",
  paused: "paused",
  "not-running": "not running",
};
const rosterStatusLabel = (status: ResidentRosterStatus): string => ROSTER_STATUS_LABELS[status];

const ROSTER_STATUS_STYLES: Record<ResidentRosterStatus, Style> = {
  running: green,
  "standing-by": cyan,
  paused: yellow,
  "not-running": dim,
};

const ROSTER_COLUMNS: readonly TableColumn[] = [
  { header: "NAME", flexible: true, minWidth: 8 },
  { header: "MODE" },
  { header: "PROVIDER" },
  { header: "MODEL", flexible: true, minWidth: 6 },
  { header: "REPOSITORY", flexible: true, minWidth: 8 },
  { header: "KIND" },
  { header: "STATUS" },
  { header: "NEXT WAKE", keep: true },
];

/** A repository path as its last segment, so a row reads as the name a person knows. */
const repoLabel = (path: string | null): string => (path === null ? "-" : (path.split(/[\\/]/).filter(Boolean).pop() ?? path));

async function ls(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(argv, LS_SPECS);
  if (!parsed.ok) return usageError(io, "resident ls", parsed.message, LS_USAGE);
  const { flags, positionals } = parsed.args;
  if (positionals.length > 0) return usageError(io, "resident ls", "unexpected argument " + positionals[0], LS_USAGE);
  const reading = await readDaemon(io, "/dispatch/residents/profiles", RESIDENT_TIMEOUT_MS);
  if (!reading.ok) {
    io.stderr("mctl resident ls: " + reading.problem + "\n");
    return 1;
  }
  const roster = ResidentRosterAnswerSchema.safeParse(reading.body);
  if (!roster.success) {
    io.stderr("mctl resident ls: " + UNREADABLE_ANSWER_PROBLEM + "\n");
    return 1;
  }
  if (flags.has("json")) {
    emitJson(io, roster.data);
    return 0;
  }
  const rows = roster.data.profiles;
  if (rows.length === 0) {
    io.stdout("No resident profiles. Create one with `mctl resident create`.\n");
    return 0;
  }
  const color = colorFor(io, flags.has("no-color"));
  const now = (io.now ?? Date.now)();
  const { lines } = layoutTable(
    ROSTER_COLUMNS,
    rows.map((p) => [
      p.name,
      p.mode === "loop" ? "loop" : "on call",
      AGENT_IDENTITY[p.agent as keyof typeof AGENT_IDENTITY]?.label ?? p.agent,
      p.model ?? "-",
      repoLabel(p.repository),
      p.builtIn ? "built-in" : "custom",
      { text: rosterStatusLabel(p.status), ...(color ? { style: ROSTER_STATUS_STYLES[p.status] } : {}) },
      p.nextWakeAt !== null ? untilTime(p.nextWakeAt, now) : "-",
    ]),
    { maxWidth: io.columns, headerStyle: color ? bold : undefined },
  );
  io.stdout(lines.join("\n") + "\n");
  return 0;
}

export const command: CommandSpec = {
  name: "resident",
  summary: "Author and launch resident profiles",
  get usage() {
    return usageLines();
  },
  completion: {
    subcommands: SUBCOMMANDS.map((s) => ({
      name: s.name,
      summary: s.summary,
      implemented: s.implemented,
      flags: s.flags,
      ...(s.positionals ? { positionals: s.positionals } : {}),
      ...(s.values ? { values: s.values } : {}),
    })),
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
