// `mctl resident create`: author a resident profile from the terminal. The command runs through the
// CLI's injectable IO and fetch seam against a fake daemon. The fake answers the catalogs and the
// new-profile defaults from their real builders and validates and defaults a create with the real
// request schema, so neither the test nor the command holds a copy of a default.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { CliIo } from "../src/cli/commands/index.ts";
import { parseCadence, refusalReason } from "../src/cli/commands/resident.ts";
import { runCli, usageText } from "../src/cli/index.ts";
import { editInEditor, editorCommand, splitCommand, terminalAsk } from "../src/cli/present/prompt.ts";
import { stripAnsi } from "../src/cli/present/style.ts";
import { modelsCatalog, personasCatalog, profilesCatalog, reposCatalog } from "../src/server/home-dispatch/catalog.ts";
import { ResidentProfileCreatedSchema } from "../src/shared/home-dispatch-resident-profiles.ts";
import { CreateResidentProfileSchema } from "../src/shared/protocol.ts";
import {
  ResidentProfileDefaultsSchema,
  ResidentProfileSchema,
  residentNewProfileDefaults,
  type ResidentProfile,
} from "../src/shared/residents.ts";
import { tempDir } from "./temp-root.mjs";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const PERSONAS = [
  { id: "builtin:architect", name: "Architect", builtin: true },
  { id: "persona-7", name: "Release Captain" },
];
const REPOS = ["/work/mission-control", "/work/other-repo"];
const NAME_TAKEN = "a resident profile named Doc Gardener already exists";

interface Daemon {
  /** Live profile names, so a duplicate is refused. */
  live: string[];
  /** Every request the command made, as `METHOD path`, in order. */
  calls: string[];
  /** The `settings` of each create, exactly as sent. */
  sent: Array<Record<string, unknown>>;
  flagOff?: boolean;
  /** The Persona catalog is empty. */
  noPersonas?: boolean;
}

function daemon(over: Partial<Daemon> = {}): Daemon {
  return { live: [], calls: [], sent: [], ...over };
}

function fakeFetch(d: Daemon): NonNullable<CliIo["fetch"]> {
  return async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    d.calls.push(`${method} ${parsed.pathname}`);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (d.flagOff) return reply(404, { error: "This feature is disabled.", feature: "headless-mode" });
    const catalog = /^\/dispatch\/catalog\/(.+)$/.exec(parsed.pathname)?.[1];
    if (catalog === "models") return reply(200, modelsCatalog());
    if (catalog === "personas") return reply(200, personasCatalog(d.noPersonas ? [] : PERSONAS));
    if (catalog === "profiles") return reply(200, profilesCatalog([]));
    if (catalog === "repos") {
      const path = parsed.searchParams.get("path");
      const holds = (dir: string | null) => REPOS.find((r) => dir === r || dir?.startsWith(r + "/")) ?? null;
      return reply(200, reposCatalog(REPOS, holds(parsed.searchParams.get("here")), parsed.searchParams.has("path") ? holds(path) : undefined));
    }
    if (parsed.pathname === "/dispatch/residents/profile-defaults") return reply(200, { defaults: residentNewProfileDefaults() });
    if (parsed.pathname === "/dispatch/residents/profiles" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
      d.sent.push(body.settings);
      const checked = CreateResidentProfileSchema.safeParse(body);
      if (!checked.success) {
        return reply(400, { error: checked.error.message });
      }
      const settings = checked.data.settings;
      if (d.live.includes(settings.identity.name)) return reply(409, { error: NAME_TAKEN });
      d.live.push(settings.identity.name);
      const profile = { id: "profile-1", name: settings.identity.name, revision: 1, archivedAt: null, createdAt: NOW, updatedAt: NOW, settings };
      return reply(201, { profile });
    }
    return reply(404, {});
  };
}

interface Run {
  code: number;
  out: string;
  err: string;
  asked: string[];
  picked: string[];
}

interface RunOptions {
  tty?: boolean;
  /** Answers to successive `ask` calls; `null` cancels. */
  answers?: Array<string | null>;
  /** Indexes chosen by successive pickers; `null` cancels. */
  choices?: Array<number | null>;
  edited?: string | null;
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
}

async function run(d: Daemon, argv: string[], options: RunOptions = {}): Promise<Run> {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const picked: string[] = [];
  const answers = [...(options.answers ?? [])];
  const choices = [...(options.choices ?? [])];
  const tty = options.tty === true;
  const io: CliIo = {
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
    env: { MISSION_API_TOKEN: "token", ...options.env },
    cwd: options.cwd ?? "/work/mission-control",
    stdinIsTty: tty,
    stdoutIsTty: tty,
    fetch: fakeFetch(d),
    ...(tty
      ? {
          ask: async (q) => (asked.push(q), answers.shift() ?? null),
          pick: async (prompt) => (picked.push(prompt), choices.shift() ?? null),
          ...(options.edited !== undefined ? { edit: async () => options.edited ?? null } : {}),
        }
      : {}),
    ...(options.stdin !== undefined ? { readStdin: async () => options.stdin! } : {}),
  };
  const code = await runCli(["resident", "create", ...argv], io);
  return { code, out, err, asked, picked };
}

const created = (d: Daemon): ResidentProfile => {
  const settings = d.sent.at(-1)!;
  return ResidentProfileSchema.parse({
    id: "profile-1", name: (settings.identity as { name: string }).name, revision: 1, archivedAt: null, createdAt: NOW, updatedAt: NOW,
    settings: CreateResidentProfileSchema.parse({ settings }).settings,
  });
};

test("1. a name and --persona create a profile whose other fields are the server's new-profile defaults", async () => {
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--persona", "release-captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  // The command sent only what was set: no default of its own went over the wire.
  assert.deepEqual(d.sent, [{ identity: { name: "Doc Gardener" }, persona: { personaId: "persona-7" } }]);
  const profile = ResidentProfileSchema.parse(JSON.parse(r.out));
  assert.deepEqual(ResidentProfileDefaultsSchema.parse(profile.settings), residentNewProfileDefaults());
  assert.equal(profile.settings.persona.personaId, "persona-7");
  assert.equal(profile.settings.instructions.markdown, "");
});

test("1. an exact display name in any case resolves the Persona, and a prefix is refused with a did-you-mean", async () => {
  const d = daemon();
  assert.equal((await run(d, ["A", "--persona", "RELEASE CAPTAIN"])).code, 0);
  const miss = await run(daemon(), ["B", "--persona", "release"]);
  assert.equal(miss.code, 2);
  assert.match(miss.err, /unknown persona release\. Did you mean release-captain\?/);
});

test("2. with neither Persona nor instructions on a terminal the role prompt appears", async () => {
  const d = daemon();
  // The role picker offers a Persona, then the Persona picker chooses Release Captain (index 1).
  const r = await run(d, ["Doc Gardener"], { tty: true, edited: "Write the docs.", choices: [0, 1] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.picked, ["What gives the resident its role?", "Choose a Persona"]);
  assert.equal((d.sent[0]!.persona as { personaId: string }).personaId, "persona-7");
  assert.match(r.out, /Role\s+Persona Release Captain/);
});

test("2. the role prompt can take instructions written in the editor", async () => {
  const d = daemon();
  const r = await run(d, ["Doc Gardener"], { tty: true, edited: "Tend the docs.\n", choices: [1] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(d.sent[0]!.instructions, { markdown: "Tend the docs.\n" });
  assert.match(r.out, /Role\s+profile instructions/);
});

test("2. the name is prompted for on a terminal, and a cancelled prompt exits 130 with nothing written", async () => {
  const named = daemon();
  const ok = await run(named, ["--persona", "architect"], { tty: true, answers: ["Night Watch"] });
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(ok.asked, ["Name for the resident profile:"]);
  assert.equal((named.sent[0]!.identity as { name: string }).name, "Night Watch");

  const cancelled = daemon();
  assert.equal((await run(cancelled, ["--persona", "architect"], { tty: true, answers: [null] })).code, 130);
  assert.equal((await run(cancelled, ["Night"], { tty: true, choices: [null] })).code, 130);
  assert.deepEqual(cancelled.sent, []);
});

test("2. it prompts only for what has no default: nothing is asked when the name and a Persona are given", async () => {
  const r = await run(daemon(), ["Night Watch", "--persona", "architect"], { tty: true });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.asked, r.picked], [[], []]);
});

test("2. without a terminal a missing name or role exits 2 naming the flag, and nothing is written", async () => {
  const noName = daemon();
  const a = await run(noName, ["--persona", "architect"]);
  assert.equal(a.code, 2);
  assert.match(a.err, /missing the profile name/);
  const noRole = daemon();
  const b = await run(noRole, ["Doc Gardener"]);
  assert.equal(b.code, 2);
  assert.match(b.err, /--persona <name> or --instructions-file <path\|->/);
  assert.deepEqual([noName.sent, noRole.sent], [[], []]);
  assert.equal(b.out, "");
});

test("3. a duplicate live name is refused with the dashboard's reason and exits 1", async () => {
  const d = daemon({ live: ["Doc Gardener"] });
  const r = await run(d, ["Doc Gardener", "--persona", "architect"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(NAME_TAKEN));
  assert.equal(r.out, "");
});

test("4. --instructions-file - takes the instructions from stdin unchanged", async () => {
  const text = "  # Role\n\n\tKeep the docs tidy.  \r\n\nüñí\n\n";
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--instructions-file", "-"], { stdin: text });
  assert.equal(r.code, 0, r.err);
  assert.equal((d.sent[0]!.instructions as { markdown: string }).markdown, text);
  assert.match(r.out, /Role\s+profile instructions/);
});

test("4. --instructions-file - on a terminal never waits for stdin, and a file is read as written", async () => {
  const onTty = await run(daemon(), ["Doc Gardener", "--instructions-file", "-"], { tty: true });
  assert.equal(onTty.code, 2);
  assert.match(onTty.err, /stdin is a terminal/);

  const dir = tempDir("mctl-resident-create-");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "role.md"), "From a file.\n");
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--instructions-file", "role.md"], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  assert.equal((d.sent[0]!.instructions as { markdown: string }).markdown, "From a file.\n");
  const missing = await run(daemon(), ["Doc Gardener", "--instructions-file", "nope.md"], { cwd: dir });
  assert.equal(missing.code, 2);
});

test("5. --control-sessions and a raised --max-spend are saved and named in plain words", async () => {
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--persona", "architect", "--control-sessions", "--max-spend", "$50"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(d.sent[0]!.authority, { controlOtherSessions: true });
  assert.deepEqual(d.sent[0]!.loop, { spendCapUsd: 50 });
  assert.match(r.out, /This profile allows control of other sessions\./);
  assert.match(r.out, /saves the permission only and grants nothing to a running resident/);
  const defaultSpend = residentNewProfileDefaults().loop.spendCapUsd!;
  assert.match(r.out, new RegExp(`spend cap is raised above the default: \\$50\\.00 per rolling 24 hours, where the default is \\$${defaultSpend}\\.00`));
});

test("5. a privileged field is drawn in the accent colour on a terminal, and plain without one", async () => {
  const args = ["Doc Gardener", "--persona", "architect", "--control-sessions", "--max-spend", "50"];
  const colored = await run(daemon(), args, { tty: true });
  assert.ok(colored.out.includes("\u001b[1m\u001b[33mThis profile allows control of other sessions"));
  assert.ok(colored.out.includes("\u001b[1m\u001b[33mIts spend cap is raised above the default"));
  const plain = await run(daemon(), args, { tty: true, env: { NO_COLOR: "1" } });
  assert.equal(plain.out, stripAnsi(plain.out));
  const piped = await run(daemon(), [...args, "--no-color"], { tty: true });
  assert.equal(piped.out, stripAnsi(piped.out));
  assert.match(piped.out, /raised above the default/);
});

test("5. a cap at or below the default, and no privileged flag, call nothing out", async () => {
  const r = await run(daemon(), ["Doc Gardener", "--persona", "architect", "--max-spend", "5"]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /raised above|allows control/);
});

test("6. a model from another provider exits 2 before any write", async () => {
  const codex = modelsCatalog().providers.find((p) => p.slug === "codex")!.models[0]!;
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--persona", "architect", "--agent", "claude", "--model", codex.slug]);
  assert.equal(r.code, 2);
  assert.match(r.err, /belongs to .*codex.*not/i);
  assert.deepEqual(d.sent, []);
  assert.ok(!d.calls.includes("POST /dispatch/residents/profiles"));
  // With no --agent the model is checked against the provider the server defaults to.
  const bare = daemon();
  const defaultAgent = residentNewProfileDefaults().execution.agent;
  const other = modelsCatalog().providers.find((p) => p.slug !== defaultAgent && p.models.length > 0)!.models[0]!;
  assert.equal((await run(bare, ["Doc Gardener", "--persona", "architect", "--model", other.slug])).code, 2);
  assert.deepEqual(bare.sent, []);
});

test("6. a model of the chosen provider, with an effort, is sent by its stable value", async () => {
  const provider = modelsCatalog().providers.find((p) => p.slug === "codex")!;
  const model = provider.models[0]!;
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--persona", "architect", "--agent", "Codex", "--model", model.name.toUpperCase(), "--effort", provider.efforts[0]!]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(d.sent[0]!.execution, { agent: "codex", model: model.slug, effort: provider.efforts[0] });
});

test("6b. a Claude family alias is accepted for Claude residents and refused for another provider", async () => {
  const d = daemon();
  const ok = await run(d, ["Doc Gardener", "--persona", "architect", "--agent", "claude", "--model", "sonnet"]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(d.sent[0]!.execution, { agent: "claude", model: "sonnet" });
  assert.match(ok.out, /Model\s+Sonnet \(latest\)/);

  const bad = daemon();
  const refused = await run(bad, ["Doc Gardener", "--persona", "architect", "--agent", "codex", "--model", "sonnet"]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /belongs to .*claude.*not/i);
  assert.deepEqual(bad.sent, []);
});

test("7. --json prints only the created profile, which validates against the shared schema", async () => {
  const d = daemon();
  const r = await run(d, ["Doc Gardener", "--persona", "architect", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.equal(r.out.trim().split("\n").length, 1);
  const parsed = ResidentProfileSchema.safeParse(JSON.parse(r.out));
  assert.ok(parsed.success, String(parsed.error));
  assert.equal(parsed.data.name, "Doc Gardener");
  assert.equal(created(d).name, "Doc Gardener");
  assert.ok(ResidentProfileCreatedSchema.safeParse({ profile: JSON.parse(r.out) }).success);
});

test("mode, cadence, caps and repositories are sent as set, and the first repository is the default", async () => {
  const d = daemon();
  const r = await run(d, [
    "Doc Gardener", "--persona", "architect", "--description", "Keeps docs fresh", "--mode", "LOOP", "--cadence", "2h",
    "--max-iterations", "50", "--max-spend", "10.5", "--repo", "other-repo", "--repo", "/work/mission-control",
  ]);
  assert.equal(r.code, 0, r.err);
  const sent = d.sent[0]!;
  assert.deepEqual(sent.identity, { name: "Doc Gardener", description: "Keeps docs fresh" });
  assert.deepEqual(sent.loop, { enabled: true, delaySeconds: 7200, iterationCap: 50, spendCapUsd: 10.5 });
  assert.deepEqual(sent.workspace, { defaultRepoRoot: "/work/other-repo", additionalRepoRoots: ["/work/mission-control"] });
  assert.match(r.out, /Mode\s+loop/);
  assert.match(r.out, /Loop\s+on, wakes every 2 hours/);
  assert.match(r.out, /Repository\s+other-repo \(default\), with mission-control attached/);
  const onCall = await run(daemon(), ["Doc Gardener", "--persona", "architect", "--mode", "on-call"]);
  assert.match(onCall.out, /Mode\s+on call/);
  assert.match(onCall.out, /Loop\s+off/);
});

test("a value the daemon refuses is a usage error with its reason, and a bad value never reaches it", async () => {
  const d = daemon();
  const out = await run(d, ["Doc Gardener", "--persona", "architect", "--max-spend", "999999"]);
  assert.equal(out.code, 2);
  assert.match(out.err, /loop\.spendCapUsd: /);
  assert.doesNotMatch(out.err, /\[|"code"/);
  for (const bad of [["--cadence", "5"], ["--cadence", "soon"], ["--max-iterations", "1.5"], ["--max-spend", "lots"], ["--mode", "daily"], ["--bogus"]]) {
    const before = d.sent.length;
    const r = await run(d, ["Doc Gardener", "--persona", "architect", ...bad]);
    assert.equal(r.code, 2, bad.join(" "));
    assert.equal(d.sent.length, before, bad.join(" "));
  }
  assert.deepEqual([parseCadence("90s"), parseCadence("5m"), parseCadence("2H"), parseCadence("5"), parseCadence("m")], [90, 300, 7200, null, null]);
});

test("the summary lists the profile, and hints name only commands help lists", async () => {
  const r = await run(daemon(), ["Doc Gardener", "--persona", "architect"]);
  assert.equal(r.code, 0, r.err);
  for (const label of ["Name", "Mode", "Role", "Provider", "Model", "Repository", "Loop", "Caps"]) assert.match(r.out, new RegExp(`^  ${label}\\s`, "m"), label);
  assert.match(r.out, /^Created resident profile Doc Gardener$/m);
  // Any `mctl x` a hint names must be a command the help lists.
  const listed = new Set(usageText().split("\n").map((l) => /^ {2}(\S+)/.exec(l)?.[1]).filter(Boolean));
  for (const [, name] of r.out.matchAll(/mctl (\w+)/g)) assert.ok(listed.has(name), `hint names ${name}`);
  assert.match(r.out, /mctl resident start "Doc Gardener"/);
  const control = await run(daemon(), ["Doc Gardener", "--persona", "architect", "--control-sessions"]);
  assert.match(control.out, /A launch grants it only with `mctl resident start --control-sessions`/);
});

test("with headless mode off it prints the message mctl status prints and exits 1, before any prompt", async () => {
  const d = daemon({ flagOff: true });
  const r = await run(d, ["Doc Gardener", "--persona", "architect"]);
  assert.equal(r.code, 1);
  let statusErr = "";
  await runCli(["status"], { stdout: () => undefined, stderr: (t) => void (statusErr += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false, fetch: fakeFetch(d) });
  const problem = /mctl status: (.*)\n/.exec(statusErr)?.[1];
  assert.ok(problem && problem.includes("headless mode is off"), statusErr);
  assert.equal(r.err, `mctl resident create: ${problem}\n`);
  const asked = await run(daemon({ flagOff: true }), [], { tty: true, answers: ["x"] });
  assert.equal(asked.code, 1);
  assert.deepEqual(asked.asked, []);
  assert.deepEqual(d.sent, []);
});

test("a daemon that is down is exit 1 with the shared words", async () => {
  let err = "";
  const code = await runCli(["resident", "create", "A", "--persona", "x"], {
    stdout: () => undefined, stderr: (t) => void (err += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false,
    fetch: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(code, 1);
  assert.match(err, /did not answer/);
});

test("the command is listed once implemented, its help names create, and an unknown subcommand exits 2", async () => {
  assert.match(usageText(), /^ {2}resident {2}/m);
  const help = { out: "", err: "" };
  const io: CliIo = { stdout: (t) => void (help.out += t), stderr: (t) => void (help.err += t), env: {}, cwd: "/", stdinIsTty: false };
  assert.equal(await runCli(["resident", "--help"], io), 0);
  assert.match(help.out, /^ {7}mctl resident create \[name\]/m);
  assert.match(help.out, /^ {7}mctl resident start \[<profile>\]/m);
  assert.match(help.out, /^ {7}mctl resident ls/m);
  assert.equal(await runCli(["resident", "creat"], io), 2);
  assert.match(help.err, /Did you mean mctl resident create\?/);
  assert.equal(await runCli(["resident", "stop", "x"], io), 2);
  assert.equal(await runCli(["resident"], io), 2);
  help.out = "";
  assert.equal(await runCli(["resident", "create", "--help"], io), 0);
  assert.match(help.out, /^usage: mctl resident create \[name\]/);
});

test("the editor prompt runs the editor named by VISUAL, else EDITOR, on a private file", async () => {
  assert.equal(editorCommand({}), null);
  assert.equal(editorCommand({ EDITOR: "vi", VISUAL: "  " }), "vi");
  assert.equal(editorCommand({ EDITOR: "vi", VISUAL: "code --wait" }), "code --wait");
  assert.equal(await editInEditor({}, "x"), null);
  // The editor is run directly with the file as its last argument.
  const script = join(tempDir("mctl-editor-"), "editor.sh");
  await writeFile(script, '#!/bin/sh\nprintf written > "$1"\n', { mode: 0o755 });
  assert.equal(await editInEditor({ EDITOR: script }, "seed"), "written");
  assert.equal(await editInEditor({ EDITOR: "false" }, "seed"), null);
});

test("2. an editor that saves nothing exits 1 with nothing sent, and no Persona with no editor exits 2", async () => {
  for (const edited of ["", "  \n", null]) {
    const d = daemon();
    const r = await run(d, ["Doc Gardener"], { tty: true, edited, choices: [1] });
    assert.equal(r.code, 1, JSON.stringify(edited));
    assert.match(r.err, /no instructions were saved/);
    assert.deepEqual(d.sent, []);
  }
  const bare = daemon({ noPersonas: true });
  const r = await run(bare, ["Doc Gardener"], { tty: true });
  assert.equal(r.code, 2);
  assert.match(r.err, /no Personas to choose from and no editor/);
  assert.match(r.err, /--instructions-file/);
  assert.deepEqual(bare.sent, []);
});

test("5. a raised --max-iterations is called out with both values, and one at or below the default is not", async () => {
  const defaultCap = residentNewProfileDefaults().loop.iterationCap!;
  const base = ["Doc Gardener", "--persona", "architect"];
  const raised = await run(daemon(), [...base, "--max-iterations", String(defaultCap + 100)], { tty: true });
  assert.equal(raised.code, 0, raised.err);
  const line = `Its iteration cap is raised above the default: ${defaultCap + 100} per rolling 24 hours, where the default is ${defaultCap}.`;
  assert.ok(raised.out.includes("\u001b[1m\u001b[33m" + line));
  for (const cap of [defaultCap, defaultCap - 1]) {
    const same = await run(daemon(), [...base, "--max-iterations", String(cap)]);
    assert.equal(same.code, 0, same.err);
    assert.doesNotMatch(same.out, /iteration cap is raised/);
  }
});

test("a refusal shaped as the schema's issue list is put into words, and plain words pass through", () => {
  const issues = JSON.stringify([{ code: "too_big", path: ["settings", "loop", "spendCapUsd"], message: "Too big" }, { path: ["settings", "identity", "name"], message: "a resident needs a name" }]);
  assert.equal(refusalReason(issues), "loop.spendCapUsd: Too big; identity.name: a resident needs a name");
  assert.equal(refusalReason("a resident profile named X already exists"), "a resident profile named X already exists");
  assert.equal(refusalReason("[not json"), "[not json");
  assert.equal(refusalReason("[]"), "[]");
});

test("an editor command is split into words with quotes honored, so a quoted path with spaces is one word", () => {
  assert.deepEqual(splitCommand("code --wait"), ["code", "--wait"]);
  assert.deepEqual(splitCommand('"/Applications/Visual Studio Code.app/bin/code" --wait'), ["/Applications/Visual Studio Code.app/bin/code", "--wait"]);
  assert.deepEqual(splitCommand("'/a b/ed' -f \"x y\""), ["/a b/ed", "-f", "x y"]);
  assert.deepEqual(splitCommand("/a\\ b/ed  -n"), ["/a b/ed", "-n"]);
  assert.deepEqual(splitCommand('ed ""'), ["ed", ""]);
  assert.deepEqual(splitCommand("   "), []);
});

test("an editor named by a quoted path with spaces launches and its file is a separate argument", async () => {
  const dir = join(tempDir("mctl-editor-spaces-"), "My Editors");
  await mkdir(dir, { recursive: true });
  const script = join(dir, "ed.sh");
  await writeFile(script, '#!/bin/sh\nprintf "%s|%s" "$1" "$2" > "$2"\n', { mode: 0o755 });
  const saved = await editInEditor({ VISUAL: `"${script}" --wait` }, "seed");
  assert.match(saved ?? "", /^--wait\|.*instructions\.md$/);
});

test("the editor's own output goes to stderr, never in front of a --json answer on stdout", async () => {
  const dir = tempDir("mctl-editor-stdout-");
  const script = join(dir, "noisy.sh");
  await writeFile(script, '#!/bin/sh\necho EDITOR-SCREEN\nprintf done > "$1"\n', { mode: 0o755 });
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", "-e", `const { editInEditor } = await import(${JSON.stringify(new URL("../src/cli/present/prompt.ts", import.meta.url).href)}); process.stderr.write("RESULT:" + (await editInEditor({ EDITOR: ${JSON.stringify(script)} }, "")));`],
    { encoding: "utf8" },
  );
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /EDITOR-SCREEN/);
  assert.match(child.stderr, /RESULT:done/);
});

test("Esc, Ctrl-D and an answered line at the name prompt: the first two cancel, the last returns the text", async () => {
  const ask = (keys: string) => {
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const answer = terminalAsk({ stdin, stderr })("Name:");
    setTimeout(() => stdin.write(keys), 10);
    return answer;
  };
  assert.equal(await ask("\u001b"), null);
  assert.equal(await ask("\u0004"), null);
  assert.equal(await ask("Night Watch\r"), "Night Watch");
});

test("the summary names the role and repositories from the created profile and the daemon's catalogs", async () => {
  const r = await run(daemon(), ["Doc Gardener", "--persona", "release-captain", "--instructions-file", "-", "--repo", "mission-control"], { stdin: "Extra.\n" });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Role\s+Persona Release Captain plus profile instructions/);
  assert.match(r.out, /Repository\s+mission-control \(default\)/);
});

test("help and the command's usage line come from the one subcommand table", async () => {
  const { command } = await import("../src/cli/commands/resident.ts");
  assert.match(command.usage, /mctl resident create \[name\]/);
  // Every implemented subcommand is in both; `stop` is not one (a resident ends with `mctl complete` or `kill`).
  assert.match(command.usage, /mctl resident start \[<profile>\]/);
  assert.match(command.usage, /mctl resident ls/);
  assert.doesNotMatch(command.usage, /resident stop/);
});
