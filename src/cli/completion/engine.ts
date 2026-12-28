import { AGENT_IDENTITY } from "../../shared/agent.ts";
import { AFTER_WORK_DEFAULT, AFTER_WORK_NONE, CATALOG_SCHEMAS, type CatalogByName, type CatalogName } from "../../shared/home-dispatch-catalog.ts";
import { OpenTargetListSchema, type OpenTarget } from "../../shared/home-dispatch-open.ts";
import { SESSION_ROW_STATES, SessionListSchema, type SessionRow } from "../../shared/home-dispatch-sessions.ts";
import { TASK_PRIORITIES } from "../../shared/task.ts";
import { AGENT_TYPES, TASK_KINDS } from "../../shared/types.ts";
import type { FlagSpec } from "../args.ts";
import type { CliIo, CommandSpec } from "../commands/types.ts";
import { readDaemon } from "../daemon-read.ts";
import type { CommandCompletion, CompletionSource, CompletionSpec, CompletionValues } from "./types.ts";

/**
 * Tab completion: given the words typed after `mctl`, the candidates for the last one.
 *
 * Commands, subcommands and flags come from the command registry the help text reads, and only
 * commands that help lists are offered, so a newly implemented command completes with no change
 * here and a stub never appears. Values come from the daemon's own catalogs and session list when
 * it answers within a short deadline, and from built-in enumerations when it does not. Nothing in
 * this file writes to stderr or throws: a prompt must never show an error because of a Tab.
 */

/** How long live lookups may take in all. Long enough for a local daemon, short enough to feel instant. */
export const COMPLETION_TIMEOUT_MS = 1000;
/** `MCTL_COMPLETION_TIMEOUT_MS` may change the deadline, within these limits. */
const MIN_TIMEOUT_MS = 20;
const MAX_TIMEOUT_MS = 10_000;

export interface Candidate {
  value: string;
  description?: string;
}

export interface CompletionResult {
  candidates: readonly Candidate[];
  /** True when the position also takes a file path, which the shell completes itself. */
  files: boolean;
}

/** The catalog-backed and file flags whose meaning is the same in every command. */
const SHARED_FLAG_SOURCES: Readonly<Record<string, CompletionSource>> = {
  kind: "kind",
  "after-work": "workflow",
  agent: "provider",
  provider: "provider",
  model: "model",
  effort: "effort",
  persona: "persona",
  repo: "repo",
  stream: "stream",
  state: "state",
  priority: "priority",
  "depends-on": "task",
  file: "file",
  "instructions-file": "file",
};

const FILES = "@files";

export function completionDeadline(env: CliIo["env"]): number {
  const given = Number.parseInt(env.MCTL_COMPLETION_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(given) ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, given)) : COMPLETION_TIMEOUT_MS;
}

/** One deadline for every lookup a completion makes, with each read answered at most once. */
class Lookups {
  private readonly cache = new Map<string, Promise<unknown>>();
  private readonly until: number;

  constructor(
    private readonly io: Pick<CliIo, "env" | "fetch">,
    timeoutMs: number,
  ) {
    this.until = Date.now() + timeoutMs;
  }

  /** The daemon's answer for `path`, or null for any reason it is not usable: down, refused, flag off, slow, unreadable. */
  private get(path: string): Promise<unknown> {
    const known = this.cache.get(path);
    if (known) return known;
    const read = this.read(path);
    this.cache.set(path, read);
    return read;
  }

  private async read(path: string): Promise<unknown> {
    const remaining = this.until - Date.now();
    if (remaining <= 0) return null;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, remaining);
    });
    try {
      // The race, not only the abort signal, ends the wait: a client that ignores its signal must not hang a prompt.
      const reading = await Promise.race([readDaemon(this.io, path, remaining, controller.signal), late]);
      return reading !== null && reading.ok ? reading.body : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async catalog<N extends CatalogName>(name: N): Promise<CatalogByName[N] | null> {
    const body = await this.get(`/dispatch/catalog/${name}`);
    const parsed = CATALOG_SCHEMAS[name].safeParse(body);
    return parsed.success ? (parsed.data as CatalogByName[N]) : null;
  }

  async rows(): Promise<readonly SessionRow[]> {
    const parsed = SessionListSchema.safeParse(await this.get("/dispatch/sessions?all=1&tasks=1"));
    return parsed.success ? parsed.data.sessions : [];
  }

  async openTargets(): Promise<readonly OpenTarget[]> {
    const parsed = OpenTargetListSchema.safeParse(await this.get("/dispatch/open-targets"));
    return parsed.success ? parsed.data.targets : [];
  }
}

interface Typed {
  /** Values given so far, by long flag name, in order. */
  seen: ReadonlyMap<string, readonly string[]>;
}

const asList = (spec: CompletionSpec): readonly CompletionValues[] => (Array.isArray(spec) ? (spec as readonly CompletionValues[]) : [spec as CompletionValues]);

const clean = (text: string): string => text.replace(/[\t\r\n]+/g, " ").trim();

/** The candidates of one source. A source that cannot be read live gives its built-in words, or none. */
async function candidatesOf(source: CompletionValues, typed: Typed, lookups: Lookups): Promise<{ list: Candidate[]; files: boolean }> {
  if (typeof source !== "string") return { list: source.values.map((value) => ({ value })), files: false };
  const list: Candidate[] = [];
  switch (source) {
    case "file":
      return { list, files: true };
    case "state":
      return { list: SESSION_ROW_STATES.map((value) => ({ value })), files: false };
    case "priority":
      return { list: TASK_PRIORITIES.map((value) => ({ value })), files: false };
    case "provider":
      return { list: AGENT_TYPES.map((value) => ({ value, description: AGENT_IDENTITY[value].label })), files: false };
    case "kind": {
      const catalog = await lookups.catalog("kinds");
      if (catalog) return { list: catalog.kinds.map((k) => ({ value: k.slug, description: k.name })), files: false };
      return { list: TASK_KINDS.map((value) => ({ value })), files: false };
    }
    case "workflow": {
      list.push({ value: AFTER_WORK_NONE, description: "No workflow" }, { value: AFTER_WORK_DEFAULT, description: "The kind's own default" });
      const catalog = await lookups.catalog("workflows");
      for (const w of catalog?.workflows ?? []) list.push({ value: w.slug, description: w.name });
      return { list, files: false };
    }
    case "model":
    case "effort": {
      const catalog = await lookups.catalog("models");
      if (!catalog) return { list, files: false };
      // The provider the person already chose; with none chosen, every provider's words.
      const chosen = (typed.seen.get("agent") ?? typed.seen.get("provider"))?.at(-1)?.toLowerCase();
      const providers = chosen === undefined ? catalog.providers : catalog.providers.filter((p) => p.slug.toLowerCase() === chosen || p.name.toLowerCase() === chosen);
      for (const provider of providers) {
        if (source === "model") for (const m of provider.models) list.push({ value: m.slug, description: m.name });
        else for (const effort of provider.efforts) list.push({ value: effort });
      }
      return { list, files: false };
    }
    case "persona": {
      const catalog = await lookups.catalog("personas");
      return { list: (catalog?.personas ?? []).map((p) => ({ value: p.slug, description: p.name })), files: false };
    }
    case "repo": {
      const catalog = await lookups.catalog("repos");
      return { list: (catalog?.repos ?? []).map((r) => ({ value: r.slug, description: r.path })), files: true };
    }
    case "profile": {
      const catalog = await lookups.catalog("profiles");
      return { list: (catalog?.profiles ?? []).map((p) => ({ value: p.slug, description: p.name })), files: false };
    }
    case "profile-name": {
      // `mctl open` matches a profile by display name or id, never by slug, so offer the name.
      const catalog = await lookups.catalog("profiles");
      return { list: (catalog?.profiles ?? []).map((p) => ({ value: /[\t\r\n]/.test(p.name) ? p.id : p.name, description: p.slug })), files: false };
    }
    case "session": {
      const rows = (await lookups.rows()).filter((row) => row.state !== "ended");
      return { list: rows.map((row) => ({ value: /[\t\r\n]/.test(row.name) ? row.sessionId : row.name, description: [row.provider, row.state.replace(/_/g, " "), row.task].filter(Boolean).join(", ") })), files: false };
    }
    case "task": {
      const rows = (await lookups.rows()).filter((row) => row.taskId !== undefined);
      return { list: rows.map((row) => ({ value: row.callSign ?? row.task ?? row.name, description: row.task })), files: false };
    }
    case "stream": {
      const targets = (await lookups.openTargets()).filter((target) => target.kind === "stream");
      return {
        list: targets.map((target) => ({
          value: /[\t\r\n]/.test(target.name) ? target.id : target.name,
          description: target.detail ?? "work stream",
        })),
        files: false,
      };
    }
  }
}

/** Candidates for one position or flag value, filtered to what `prefix` starts, de-duplicated, in the source's order. */
async function valuesFor(spec: CompletionSpec, typed: Typed, lookups: Lookups, prefix: string, lead = ""): Promise<CompletionResult> {
  const wanted = prefix.toLowerCase();
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  let files = false;
  for (const source of asList(spec)) {
    const got = await candidatesOf(source, typed, lookups);
    files ||= got.files;
    for (const item of got.list) {
      const value = clean(item.value);
      const key = value.toLowerCase();
      if (value === "" || seen.has(key) || !key.startsWith(wanted)) continue;
      seen.add(key);
      const description = item.description === undefined ? "" : clean(item.description);
      candidates.push({ value: lead + value, ...(description !== "" ? { description } : {}) });
    }
  }
  return { candidates, files };
}

const NOTHING: CompletionResult = { candidates: [], files: false };

/** What `words` (the arguments after `mctl`, the last being the one under the cursor) can be completed to. */
export async function complete(
  words: readonly string[],
  io: Pick<CliIo, "env" | "fetch">,
  commands: readonly CommandSpec[],
): Promise<CompletionResult> {
  try {
    return await completeWords(words.length === 0 ? [""] : words, io, commands);
  } catch {
    return NOTHING;
  }
}

async function completeWords(words: readonly string[], io: Pick<CliIo, "env" | "fetch">, commands: readonly CommandSpec[]): Promise<CompletionResult> {
  const current = words.at(-1)!;
  const before = words.slice(0, -1);
  const lowerCurrent = current.toLowerCase();
  const startsWith = (value: string): boolean => value.toLowerCase().startsWith(lowerCurrent);
  // A stub is registered but never listed by help, so it is never offered either.
  const listed = commands.filter((c) => c.implemented);

  if (before.length === 0) {
    if (current.startsWith("-")) return { candidates: ["--help"].filter(startsWith).map((value) => ({ value })), files: false };
    const named = listed.map((c): Candidate => ({ value: c.name, description: c.summary }));
    return { candidates: [...named, { value: "help", description: "List the commands" }].filter((c) => startsWith(c.value)), files: false };
  }

  const command = listed.find((c) => c.name === before[0]);
  if (!command) return NOTHING;
  let spec: CommandCompletion = command.completion ?? {};
  let rest = before.slice(1);

  if (spec.subcommands !== undefined) {
    const offered = spec.subcommands.filter((s) => s.implemented !== false);
    if (rest.length === 0) {
      if (current.startsWith("-")) return NOTHING;
      return { candidates: offered.filter((s) => startsWith(s.name)).map((s) => ({ value: s.name, description: s.summary })), files: false };
    }
    const sub = offered.find((s) => s.name === rest[0]);
    if (!sub) return NOTHING;
    spec = { flags: sub.flags ?? [], positionals: sub.positionals ?? [], values: sub.values ?? {} };
    rest = rest.slice(1);
  }

  const flags = spec.flags ?? [];
  const byName = (name: string): FlagSpec | undefined => flags.find((f) => f.name === name);
  const byShort = (short: string): FlagSpec | undefined => flags.find((f) => f.short === short);
  const seen = new Map<string, string[]>();
  const used = new Set<string>();
  let positionals = 0;
  let pending: FlagSpec | undefined;
  const note = (flag: FlagSpec, value?: string): void => {
    used.add(flag.name);
    if (value !== undefined) seen.set(flag.name, [...(seen.get(flag.name) ?? []), value]);
  };

  for (const word of rest) {
    if (pending) {
      note(pending, word);
      pending = undefined;
    } else if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const flag = byName(equals === -1 ? word.slice(2) : word.slice(2, equals));
      if (!flag) continue;
      if (flag.takesValue && equals === -1) pending = flag;
      else note(flag, equals === -1 ? undefined : word.slice(equals + 1));
    } else if (word.startsWith("-") && word !== "-") {
      const flag = byShort(word.slice(1));
      if (flag?.takesValue) pending = flag;
      else if (flag) note(flag);
    } else {
      positionals++;
    }
  }

  const typed: Typed = { seen };
  const lookups = new Lookups(io, completionDeadline(io.env));
  const specFor = (flag: FlagSpec): CompletionSpec | undefined => spec.values?.[flag.name] ?? SHARED_FLAG_SOURCES[flag.name];

  if (pending) {
    const wanted = specFor(pending);
    return wanted === undefined ? NOTHING : valuesFor(wanted, typed, lookups, current);
  }

  if (current.startsWith("--")) {
    const equals = current.indexOf("=");
    if (equals !== -1) {
      const flag = byName(current.slice(2, equals));
      const wanted = flag?.takesValue ? specFor(flag) : undefined;
      return wanted === undefined ? NOTHING : valuesFor(wanted, typed, lookups, current.slice(equals + 1), current.slice(0, equals + 1));
    }
  }

  if (current.startsWith("-")) {
    // Both spellings of a flag come from its one `FlagSpec`, and using either one retires both.
    const open = flags.filter((f) => f.repeatable === true || !used.has(f.name));
    const spellings = open.flatMap((f) => [{ value: "--" + f.name }, ...(f.short !== undefined ? [{ value: "-" + f.short }] : [])]);
    return { candidates: spellings.filter((c) => startsWith(c.value)), files: false };
  }

  const positional = spec.positionals?.[positionals];
  return positional === undefined ? NOTHING : valuesFor(positional, typed, lookups, current);
}

/** The text a shell script reads: an optional `@files` line, then one candidate per line, `value<TAB>description`. */
export function renderCandidates(result: CompletionResult): string {
  const lines = result.candidates.map((c) => (c.description === undefined ? c.value : `${c.value}\t${c.description}`));
  return [...(result.files ? [FILES] : []), ...lines].map((line) => line + "\n").join("");
}
