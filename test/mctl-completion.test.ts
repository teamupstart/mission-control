// `mctl completion`: the shell scripts and the candidates they ask for. Commands run through the CLI's
// injectable IO and fetch seam against a fake daemon whose catalogs are checked by the real schemas, so
// no list of commands, flags or values lives in the test. No model tokens, network or operator state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COMPLETION_TIMEOUT_MS, complete, completionDeadline, renderCandidates } from "../src/cli/completion/engine.ts";
import { COMPLETION_SHELLS, completionScript } from "../src/cli/completion/scripts.ts";
import { COMMANDS, type CliIo, type CommandSpec } from "../src/cli/commands/index.ts";
import { runCli, usageText } from "../src/cli/index.ts";
import { AFTER_WORK_DEFAULT, AFTER_WORK_NONE, CATALOG_SCHEMAS, type CatalogByName, type CatalogName } from "../src/shared/home-dispatch-catalog.ts";
import { SESSION_ROW_STATES, SessionListSchema } from "../src/shared/home-dispatch-sessions.ts";
import { AGENT_TYPES, TASK_KINDS } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// ---- the fake daemon ----

const CATALOGS: { [N in CatalogName]: CatalogByName[N] } = {
  kinds: { kinds: [{ slug: "ship", name: "Ship", default: true }, { slug: "scout", name: "Scout", default: false }] },
  workflows: {
    workflows: [
      { slug: "no-mistakes-review", name: "No Mistakes Review", id: "builtin-workflow:nmr", builtin: true, defaultForKinds: ["ship"] },
      { slug: "nightly-audit", name: "Nightly Audit", id: "wf-1", builtin: false, defaultForKinds: [] },
    ],
  },
  models: {
    providers: [
      { slug: "claude", name: "Claude Code", efforts: ["low", "high"], models: [{ slug: "opus-4-8", name: "Opus 4.8", default: true }, { slug: "sonnet-5-5", name: "Sonnet 5.5", default: false }] },
      { slug: "codex", name: "Codex", efforts: ["minimal", "medium"], models: [{ slug: "gpt-5-codex", name: "GPT-5 Codex", default: true }, { slug: "gpt-5-mini", name: "GPT-5 Mini", default: false }] },
    ],
  },
  personas: { personas: [{ slug: "architect", name: "Architect", id: "builtin:architect", builtin: true }, { slug: "reviewer", name: "Reviewer", id: "p-2", builtin: false }] },
  repos: { repos: [{ slug: "mission-control", name: "mission-control", path: "/work/mission-control", default: true }, { slug: "other-repo", name: "other-repo", path: "/work/other-repo", default: false }] },
  profiles: { profiles: [{ slug: "dependency-watcher", name: "Dependency Watcher", id: "prof-1", builtin: false }] },
};

const ROW = { kind: "task", needsYou: false, agent: "claude", provider: "Claude Code" } as const;
const SESSIONS = SessionListSchema.parse({
  sessions: [
    { ...ROW, sessionId: "sdk:1", taskId: "t-1", name: "Granite", callSign: "Granite", sessionName: "sdk-name", state: "working", task: "Add the ls command" },
    { ...ROW, sessionId: "sdk:2", taskId: "t-2", name: "Basalt", callSign: "Basalt", state: "ended", task: "Finished work" },
    { ...ROW, sessionId: "proc:3", kind: "ad-hoc", name: "pi 200", state: "idle" },
  ],
});

interface Daemon {
  /** Every path asked, in order. */
  calls: string[];
  fetch: NonNullable<CliIo["fetch"]>;
}

function fakeDaemon(): Daemon {
  const calls: string[] = [];
  const fetch: Daemon["fetch"] = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.pathname + parsed.search);
    const catalog = /^\/dispatch\/catalog\/(\w+)$/.exec(parsed.pathname)?.[1] as CatalogName | undefined;
    if (catalog && catalog in CATALOGS) return Response.json(CATALOG_SCHEMAS[catalog].parse(CATALOGS[catalog]));
    if (parsed.pathname === "/dispatch/sessions") return Response.json(SESSIONS);
    return new Response("{}", { status: 404 });
  };
  return { calls, fetch };
}

function harness(fetch?: CliIo["fetch"], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { MISSION_API_TOKEN: "t0ken", ...env },
    cwd: "/work/mission-control", stdinIsTty: false, ...(fetch ? { fetch } : {}),
  };
  return { io, out, err };
}

/** What Tab offers after `mctl <typed>`: the values, with the `@files` line kept apart. */
async function tab(typed: string, fetch?: CliIo["fetch"], env: Record<string, string> = {}) {
  const h = harness(fetch, env);
  // The current word is whatever follows the last space, as a shell hands it over.
  const words = typed.split(" ");
  const code = await runCli(["completion", "candidates", "--", ...words], h.io);
  const lines = h.out.join("").split("\n").filter((l) => l !== "");
  return {
    code,
    err: h.err.join(""),
    files: lines.includes("@files"),
    values: lines.filter((l) => l !== "@files").map((l) => l.split("\t")[0]!),
    lines,
  };
}

// ---- 1. the scripts ----

test("each shell's script is printed, and asks mctl for the candidates (criterion 1)", async () => {
  for (const shell of COMPLETION_SHELLS) {
    const h = harness();
    assert.equal(await runCli(["completion", shell], h.io), 0, shell);
    assert.equal(h.out.join(""), completionScript(shell));
    assert.match(h.out.join(""), /mctl completion candidates --/, shell);
    assert.equal(h.err.join(""), "");
  }
  const upper = harness();
  assert.equal(await runCli(["completion", "ZSH"], upper.io), 0);
  assert.equal(upper.out.join(""), completionScript("zsh"));
});

test("completion help shows the install steps of every shell, and docs/cli.md carries them", async () => {
  const h = harness();
  assert.equal(await runCli(["completion", "--help"], h.io), 0);
  const help = h.out.join("");
  assert.match(help, /^usage: mctl completion \(zsh\|bash\|fish\)/);
  for (const shell of COMPLETION_SHELLS) assert.match(help, new RegExp(`mctl completion ${shell}`), shell);
  const installs = [...help.matchAll(/mctl completion (?:zsh|bash|fish) > \S+/g)].map((m) => m[0]);
  for (const shell of COMPLETION_SHELLS) assert.ok(installs.some((i) => i.startsWith(`mctl completion ${shell} >`)), shell);
  // Bash has a way that needs no bash-completion package, and says so.
  assert.match(help, /~\/\.bashrc/);
  // A redirect cannot create its folder, so help and docs both say to make it first.
  const docsForMkdir = readFileSync(resolvePath(fileURLToPath(new URL("../docs/cli.md", import.meta.url))), "utf8");
  for (const text of [help, docsForMkdir]) assert.match(text, /mkdir -p ~\/\.zsh\/completions/);
  // zsh needs the completion system started, in help and in the docs.
  const docsText = readFileSync(resolvePath(fileURLToPath(new URL("../docs/cli.md", import.meta.url))), "utf8");
  for (const text of [help, docsText]) assert.match(text, /fpath=\(~\/\.zsh\/completions \$fpath\)\s+autoload -Uz compinit\s+compinit/);
  const docs = readFileSync(resolvePath(fileURLToPath(new URL("../docs/cli.md", import.meta.url))), "utf8");
  for (const install of installs) assert.ok(docs.includes(install), install);
});

test("a missing or unknown shell is a usage error with the valid choices, and prints no script", async () => {
  const none = harness();
  assert.equal(await runCli(["completion"], none.io), 2);
  assert.match(none.err.join(""), /missing the shell\. Choose one of zsh, bash, fish/);
  assert.equal(none.out.join(""), "");

  const typo = harness();
  assert.equal(await runCli(["completion", "zhs"], typo.io), 2);
  assert.match(typo.err.join(""), /unknown shell zhs\. Did you mean zsh\? Choose one of zsh, bash, fish/);
  assert.equal(typo.out.join(""), "");

  const flag = harness();
  assert.equal(await runCli(["completion", "--frob"], flag.io), 2);
});

const hasShell = (name: string): boolean => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0;

for (const [shell, args] of [["bash", ["-n"]], ["zsh", ["-n"]], ["fish", ["--no-execute"]]] as const) {
  test(`the ${shell} script is syntactically valid`, { skip: !hasShell(shell) }, () => {
    const dir = tempDir("mctl-completion-");
    const file = join(dir, `mctl.${shell}`);
    writeFileSync(file, completionScript(shell));
    const result = spawnSync(shell, [...args, file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  });
}

test("the documented bash install loads the script and completes through the real binary", { skip: !hasShell("bash") }, () => {
  const dir = tempDir("mctl-completion-bash-");
  const main = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
  const loader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
  const bin = join(dir, "mctl");
  const tsconfig = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  writeFileSync(bin, `#!/bin/sh\nexport TSX_TSCONFIG_PATH="${tsconfig}"\nexec "${process.execPath}" --import "${loader}" "${main}" "$@"\n`);
  chmodSync(bin, 0o755);
  // A port nothing listens on: completion falls back to its built-in words.
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, MISSION_HOME: join(dir, "state"), MISSION_API_TOKEN: "t", MISSION_PORT: "1", MCTL_COMPLETION_TIMEOUT_MS: "300" };
  const script = 'eval "$(mctl completion bash)"; COMP_WORDS=(mctl run --kind sc); COMP_CWORD=3; _mctl_complete; printf "%s\\n" "${COMPREPLY[@]}"';
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env, cwd: dir });
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "scout \n");
});

/** A stand-in `mctl` that records the words it is asked about and answers a fixed list, so a script is tested without node. */
function fakeMctl(answer: string) {
  const dir = tempDir("mctl-completion-fake-");
  const record = join(dir, "args");
  // The answer is written as is, so a candidate may hold any character a name can.
  writeFileSync(join(dir, "answer"), answer.replace(/\\t/g, "\t").replace(/\\n/g, "\n"));
  writeFileSync(join(dir, "mctl"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\ncat "${join(dir, "answer")}"\n`);
  chmodSync(join(dir, "mctl"), 0o755);
  return { dir, record, read: () => readFileSync(record, "utf8").split("\n").slice(0, -1).slice(3) };
}

const quoteForBash = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

test("bash gives the engine unquoted, re-joined words, and quotes what it inserts", { skip: !hasShell("bash") }, () => {
  const fake = fakeMctl("pi 200\\tclaude\\n");
  const run = (words: string[], cword: number) => {
    const script = `eval ${quoteForBash(completionScript("bash"))}; COMP_WORDS=(${words.map((w) => quoteForBash(w)).join(" ")}); COMP_CWORD=${cword}; _mctl_complete; printf '%s\\n' "\${COMPREPLY[@]}"`;
    return spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: fake.dir } });
  };
  // A quote still open: the engine sees `pi 2`, and the insertion is left for the open quote to close.
  const open = run(["mctl", "open", '"pi 2'], 2);
  assert.deepEqual(fake.read(), ["open", "pi 2"]);
  assert.equal(open.stdout, "pi 200\n");
  // No quote: the same word is escaped on the way in, and the engine sees it plain.
  const plain = run(["mctl", "open", "pi\\ 2"], 2);
  assert.deepEqual(fake.read(), ["open", "pi 2"]);
  assert.equal(plain.stdout, "pi\\ 200 \n");
  // Every backslash escape the insert step writes is undone, not only an escaped space.
  run(["mctl", "open", "Bob\\'s\\ ta"], 2);
  assert.deepEqual(fake.read(), ["open", "Bob's ta"]);
  // A single-quoted apostrophe ('\'' in the shell's own spelling) is one apostrophe for the engine.
  run(["mctl", "open", "'Bob'\\''s ta"], 2);
  assert.deepEqual(fake.read(), ["open", "Bob's ta"]);
  // Bash also splits at ':', and readline replaces only what follows the last one.
  writeFileSync(join(fake.dir, "answer"), "--repo=./reports:2024\n");
  const colon = run(["mctl", "run", "--repo", "=", "./reports", ":", "20"], 6);
  assert.deepEqual(fake.read(), ["run", "--repo=./reports:20"]);
  assert.equal(colon.stdout, "2024 \n", "only the text after the last colon is inserted");
  // Where ':' is not a word break, readline replaces the whole path, so nothing is cut off.
  const noBreak = spawnSync("bash", ["-c", `eval ${quoteForBash(completionScript("bash"))}; COMP_WORDBREAKS=" ="; COMP_WORDS=(mctl run --repo = ./reports:20); COMP_CWORD=4; _mctl_complete; printf '%s\n' "\${COMPREPLY[@]}"`], { encoding: "utf8", env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: fake.dir } });
  assert.equal(noBreak.stdout, "./reports:2024 \n");
  writeFileSync(join(fake.dir, "answer"), "pi 200\tclaude\n");
  // Bash splits at '=': the pieces are put back together for the engine.
  run(["mctl", "run", "--repo", "=", "mis"], 4);
  assert.deepEqual(fake.read(), ["run", "--repo=mis"]);
  run(["mctl", "run", "--repo", "="], 3);
  assert.deepEqual(fake.read(), ["run", "--repo="]);
});

test("bash escapes a candidate for the quote it is inserted into, so Enter cannot expand or run it", { skip: !hasShell("bash") }, () => {
  // Dollar sign, backtick, both quotes and backslashes: each is live in some quote context.
  const awkward = "a $HOME `id` \"q\" \\z 's";
  const dir = tempDir("mctl-completion-quote-");
  writeFileSync(join(dir, "answer"), awkward + "\n");
  writeFileSync(join(dir, "mctl"), `#!/bin/sh\ncat "${join(dir, "answer")}"\n`);
  chmodSync(join(dir, "mctl"), 0o755);
  for (const opening of ["", '"', "'"]) {
    // Close the quote the way a person would, then read the line back as the shell would on Enter.
    const script = `eval ${quoteForBash(completionScript("bash"))}; COMP_WORDS=(mctl open ${quoteForBash(opening + "a")}); COMP_CWORD=2; _mctl_complete; q=${quoteForBash(opening)}; line="printf %s $q\${COMPREPLY[0]}$q"; eval "$line"`;
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: "/expanded-home" } });
    assert.equal(result.stdout, awkward, `quote context ${JSON.stringify(opening)}`);
  }
});

test("bash keeps a leading ~ bare in file matches so the shell still expands it", { skip: !hasShell("bash") }, () => {
  const fake = fakeMctl("@files\\n");
  const home = tempDir("mctl-completion-home-");
  writeFileSync(join(home, "brief.md"), "");
  writeFileSync(join(home, "my notes.md"), "");
  writeFileSync(join(home, "~draft notes.md"), "");
  const read = (typed: string): string[] => {
    const script = `eval ${quoteForBash(completionScript("bash"))}; COMP_WORDS=(mctl run -f ${quoteForBash(typed)}); COMP_CWORD=3; _mctl_complete; for r in "\${COMPREPLY[@]}"; do printf '%s\\n' "$r"; eval "printf '=> %s\\n' $r"; done`;
    return spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: home, env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: home } }).stdout.split("\n").filter(Boolean);
  };
  // The inserted text keeps ~/, and what the shell reads back is the real path under HOME.
  assert.deepEqual(read("~/br"), ["~/brief.md ", `=> ${join(home, "brief.md")}`]);
  assert.deepEqual(read("~/my"), ["~/my\\ notes.md ", `=> ${join(home, "my notes.md")}`]);
  // A file whose name merely begins with ~ is not a home directory: it is escaped whole.
  assert.deepEqual(read("~dr"), ["\\~draft\\ notes.md ", "=> ~draft notes.md"]);
});

test("bash completes the path after --flag= on its own", { skip: !hasShell("bash") }, () => {
  const fake = fakeMctl("@files\\n");
  const work = tempDir("mctl-completion-files-");
  mkdirSync(join(work, "projects", "child"), { recursive: true });
  mkdirSync(join(work, "Client Projects"));
  const env = { PATH: `${fake.dir}:${process.env.PATH}`, HOME: fake.dir };
  const run = (words: string[], cword: number) => {
    const script = `eval ${quoteForBash(completionScript("bash"))}; COMP_WORDS=(${words.map((w) => quoteForBash(w)).join(" ")}); COMP_CWORD=${cword}; _mctl_complete; printf '%s\\n' "\${COMPREPLY[@]}"`;
    return spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: work, env }).stdout;
  };
  // One match, a directory: it ends in a slash and no space follows it (the command is registered with -o nospace).
  assert.equal(run(["mctl", "run", "--repo", "=", "./pro"], 4), "./projects/\n");
  // A second Tab goes on into it.
  assert.equal(run(["mctl", "run", "--repo", "=", "./projects/"], 4), "./projects/child/\n");
  assert.equal(run(["mctl", "run", "--repo", "./pro"], 3), "./projects/\n");
  // Inside a double quote after --flag=, the space stays unescaped and the quote context is the value's.
  assert.equal(run(["mctl", "run", "--repo", "=", '"./Client Pro'], 4), './Client Projects/\n');
  assert.deepEqual(fake.read(), ["run", "--repo=./Client Pro"]);
  // Outside a quote the same match is escaped.
  assert.equal(run(["mctl", "run", "--repo", "=", "./Client\\ Pro"], 4), "./Client\\ Projects/\n");
});

test("zsh gives the engine unquoted words and completes a path after --flag= on its own", { skip: !hasShell("zsh") }, () => {
  const fake = fakeMctl("pi 200\\tclaude\\n@files\\n");
  writeFileSync(join(fake.dir, "mctl.zsh"), `compdef() { : }\n${completionScript("zsh")}`);
  const script = [
    `source ${JSON.stringify(join(fake.dir, "mctl.zsh"))}`,
    `compadd() { print -r -- "compadd $*" }; compset() { print -r -- "compset $*" }; _files() { print -r -- "_files" }`,
    `words=(mctl run --repo=./pro); CURRENT=3; _mctl`,
    `words=(mctl run '--repo="./Cli'); CURRENT=3; _mctl; print -r -- "ran: $(tail -n +4 ${JSON.stringify(fake.record)} | tr "\\n" " ")"`,
    `words=(mctl run '--agent="cl"'); CURRENT=3; _mctl; print -r -- "ran: $(tail -n +4 ${JSON.stringify(fake.record)} | tr "\\n" " ")"`,
    `words=(mctl open '"./Cli"'); CURRENT=3; _mctl; print -r -- "ran: $(tail -n +4 ${JSON.stringify(fake.record)} | tr "\\n" " ")"`,
    `words=(mctl open '"pi 2'); CURRENT=3; _mctl`,
  ].join("\n");
  const result = spawnSync("zsh", ["-fc", script], { encoding: "utf8", env: { PATH: `${fake.dir}:${process.env.PATH}`, HOME: fake.dir } });
  const lines = result.stdout.split("\n");
  assert.ok(lines.includes("compset -P *="), "the --repo= prefix is set aside before files are completed");
  assert.ok(lines.includes("_files"));
  assert.ok(lines.includes("ran: run --repo=./Cli "), "the quote opening a --flag= value is removed");
  assert.ok(lines.includes("ran: run --agent=cl "), "a closed quoted value loses nothing more");
  assert.ok(lines.includes("ran: open ./Cli "), "a closed quoted word loses nothing more");
  assert.deepEqual(fake.read(), ["open", "pi 2"]);
});

test("fish gives the engine unquoted words and keeps --flag= in front of path matches", { skip: !hasShell("fish") }, () => {
  const fake = fakeMctl("pi 200\\tclaude\\n");
  const work = tempDir("mctl-completion-fish-");
  mkdirSync(join(work, "projects"));
  writeFileSync(join(fake.dir, "mctl.fish"), completionScript("fish"));
  const env = { PATH: `${fake.dir}:${process.env.PATH}`, HOME: fake.dir };
  // `complete -C` runs the registered completion for a command line, as Tab would.
  const complete = (line: string, cwd: string) =>
    spawnSync("fish", ["--no-config", "-c", `source ${JSON.stringify(join(fake.dir, "mctl.fish"))}; complete -C ${JSON.stringify(line)}`], { encoding: "utf8", env, cwd });

  const quoted = complete('mctl open "pi 2', work);
  assert.deepEqual(fake.read(), ["open", "pi 2"]);
  assert.match(quoted.stdout, /pi 200/);

  writeFileSync(join(fake.dir, "answer"), "@files\n");
  const path = complete("mctl run --repo=./pro", work);
  assert.deepEqual(fake.read(), ["run", "--repo=./pro"]);
  assert.match(path.stdout, /^--repo=\.\/projects\/?/m);

  complete('mctl run --repo="./pro', work);
  assert.deepEqual(fake.read(), ["run", "--repo=./pro"]);

  // A directory with a space in it, typed with its escape: the path helper must still see one word.
  mkdirSync(join(work, "Client Projects", "mission"), { recursive: true });
  const spaced = complete("mctl run --repo ./Client\\ Projects/mi", work);
  assert.deepEqual(fake.read(), ["run", "--repo", "./Client Projects/mi"]);
  assert.match(spaced.stdout, /Client\\? Projects\/mission/);

  // A home-relative path keeps its leading tilde unquoted so the shell can expand it.
  mkdirSync(join(fake.dir, "Documents"));
  const home = complete("mctl run -f ~/Doc", work);
  assert.deepEqual(fake.read(), ["run", "-f", "~/Doc"]);
  assert.match(home.stdout, /~\/Documents\/?/);
});

test("completionDeadline clamps MCTL_COMPLETION_TIMEOUT_MS to 20..10000 ms and defaults to one second", () => {
  const deadline = (value?: string) => completionDeadline(value === undefined ? {} : { MCTL_COMPLETION_TIMEOUT_MS: value });
  assert.equal(deadline(), COMPLETION_TIMEOUT_MS);
  assert.equal(COMPLETION_TIMEOUT_MS, 1000);
  assert.equal(deadline("abc"), 1000);
  assert.equal(deadline(""), 1000);
  assert.equal(deadline("19"), 20);
  assert.equal(deadline("20"), 20);
  assert.equal(deadline("100"), 100);
  assert.equal(deadline("10000"), 10000);
  assert.equal(deadline("10001"), 10000);
  assert.equal(deadline("-5"), 20);
});

// ---- 2. commands, subcommands and flags come from the registry ----

test("completing `mctl ` offers every command help lists and no stub (criterion 2)", async () => {
  const listed = COMMANDS.filter((c) => c.implemented).map((c) => c.name);
  const stubs = COMMANDS.filter((c) => !c.implemented).map((c) => c.name);
  assert.ok(stubs.length > 0, "the registry still holds a stub to check against");
  const r = await tab("");
  assert.equal(r.code, 0);
  assert.deepEqual(r.values.filter((v) => v !== "help").sort(), [...listed].sort());
  for (const stub of stubs) assert.ok(!r.values.includes(stub), `${stub} is a stub`);
  // Every listed command is in the help text too: one list, two readers.
  for (const name of listed) assert.match(usageText(), new RegExp(`^  ${name}\\s`, "m"));
  // A prefix narrows, in any letter case.
  assert.deepEqual((await tab("CO")).values.sort(), listed.filter((n) => n.startsWith("co")).sort());
  // The summary rides along as the description.
  assert.ok(r.lines.find((l) => l.startsWith("ls\t"))?.includes(COMMANDS.find((c) => c.name === "ls")!.summary));
});

test("a command added to the registry completes with no change to completion, and a stub added is not offered (criterion 2)", async () => {
  const run: CommandSpec["run"] = async () => 0;
  const fresh: CommandSpec = {
    name: "frobnicate", summary: "Frobnicate a thing", usage: "mctl frobnicate [--twice]", owner: "P10", implemented: true, run,
    completion: { flags: [{ name: "twice", takesValue: false }, { name: "depth", takesValue: true }], values: { depth: { values: ["shallow", "deep"] } } },
  };
  const stub: CommandSpec = { ...fresh, name: "pending", implemented: false };
  const registry = [...COMMANDS, fresh, stub];
  const io = { env: {} } as Pick<CliIo, "env" | "fetch">;
  const names = (await complete([""], io, registry)).candidates.map((c) => c.value);
  assert.ok(names.includes("frobnicate"));
  assert.ok(!names.includes("pending"));
  assert.deepEqual((await complete(["frobnicate", "--"], io, registry)).candidates.map((c) => c.value), ["--twice", "--depth"]);
  assert.deepEqual((await complete(["frobnicate", "--depth", ""], io, registry)).candidates.map((c) => c.value), ["shallow", "deep"]);
  assert.deepEqual((await complete(["pending", ""], io, registry)).candidates, []);
});

test("flags are the ones the command parses, without those already given", async () => {
  const run = await tab("run --a");
  assert.deepEqual(run.values.sort(), ["--after-work", "--agent"]);
  assert.deepEqual((await tab("run --agent codex --a")).values, ["--after-work"]);
  assert.ok(!(await tab("run --json --")).values.includes("--json"));
  // A repeatable flag stays on offer.
  assert.ok((await tab("run --repo mission-control --re")).values.includes("--repo"));
  assert.deepEqual((await tab("status --")).values.sort(), ["--json", "--line"]);
  // Both spellings of a flag come from its one spec, and using either retires both.
  const dash = (await tab("ls -")).values;
  assert.ok(dash.includes("-w") && dash.includes("--watch") && dash.includes("-o"));
  assert.deepEqual((await tab("ls -o")).values, ["-o"]);
  for (const typed of ["ls -w -", "ls --watch -"]) {
    const left = (await tab(typed)).values;
    assert.ok(!left.includes("-w") && !left.includes("--watch"), typed);
  }
  assert.ok(!(await tab("complete -y -")).values.includes("--yes"));
});

test("subcommands come from the command's own table, and a stub subcommand is not offered", async () => {
  assert.deepEqual((await tab("resident ")).values.sort(), ["create", "ls", "start"]);
  assert.deepEqual((await tab("resident s")).values, ["start"]);
  assert.deepEqual((await tab("service ")).values.sort(), ["install", "restart", "status", "uninstall"]);
  assert.deepEqual((await tab("service install --")).values.sort(), ["--replace-legacy", "--yes"]);
  assert.deepEqual((await tab("resident ls --")).values.sort(), ["--json", "--no-color"]);
  assert.deepEqual((await tab("completion ")).values, [...COMPLETION_SHELLS]);
});

// ---- 3. enumerated values ----

test("enumerated flag values are offered with no daemon at all", async () => {
  assert.deepEqual((await tab("ls --state ")).values, [...SESSION_ROW_STATES]);
  assert.deepEqual((await tab("ls --provider ")).values, [...AGENT_TYPES]);
  assert.deepEqual((await tab("run --kind ")).values, [...TASK_KINDS]);
  assert.deepEqual((await tab("run --priority ")).values, ["low", "med", "high", "blocker"]);
  assert.deepEqual((await tab("resident create --mode ")).values, ["loop", "on-call"]);
  assert.deepEqual((await tab("ls -o ")).values, ["wide"]);
  assert.deepEqual((await tab("ls --state aw")).values, ["awaiting_input", "awaiting_review"]);
  assert.deepEqual((await tab("get ")).values, ["kinds", "workflows", "models", "personas", "repos", "profiles"]);
  assert.equal((await tab("run -f ")).files, true);
});

// ---- 4. live values ----

test("`--after-work ` offers workflow slugs from the fake daemon (criterion 3)", async () => {
  const daemon = fakeDaemon();
  const r = await tab("run --after-work ", daemon.fetch);
  assert.deepEqual(r.values, [AFTER_WORK_NONE, AFTER_WORK_DEFAULT, "no-mistakes-review", "nightly-audit"]);
  assert.ok(r.lines.includes("nightly-audit\tNightly Audit"));
  assert.deepEqual(daemon.calls, ["/dispatch/catalog/workflows"]);
  assert.deepEqual((await tab("run --after-work ni", daemon.fetch)).values, ["nightly-audit"]);
  assert.deepEqual((await tab("run --after-work=n", daemon.fetch)).values, ["--after-work=none", "--after-work=no-mistakes-review", "--after-work=nightly-audit"]);
});

test("`--model ` after `--agent codex` offers only Codex models (criterion 4)", async () => {
  const daemon = fakeDaemon();
  assert.deepEqual((await tab("run --agent codex --model ", daemon.fetch)).values, ["gpt-5-codex", "gpt-5-mini"]);
  assert.deepEqual((await tab("run --model ", daemon.fetch).then((r) => r.values)).sort(), ["gpt-5-codex", "gpt-5-mini", "opus-4-8", "sonnet-5-5"]);
  assert.deepEqual((await tab("run --model gpt --agent codex --model g", daemon.fetch)).values, ["gpt-5-codex", "gpt-5-mini"]);
  assert.deepEqual((await tab("run --agent=Claude --model ", daemon.fetch)).values, ["opus-4-8", "sonnet-5-5"]);
  assert.deepEqual((await tab("resident create --agent codex --effort ", daemon.fetch)).values, ["minimal", "medium"]);
  assert.deepEqual((await tab("run --agent codex --model=gpt-5-m", daemon.fetch)).values, ["--model=gpt-5-mini"]);
  // The provider typed by display name works too.
  assert.deepEqual((await tab("run --agent Codex --model ", daemon.fetch)).values, ["gpt-5-codex", "gpt-5-mini"]);
});

test("Personas, resident profiles, repositories, kinds, sessions and tasks come from the daemon", async () => {
  const daemon = fakeDaemon();
  assert.deepEqual((await tab("run --persona ", daemon.fetch)).values, ["architect", "reviewer"]);
  assert.deepEqual((await tab("resident start ", daemon.fetch)).values, ["dependency-watcher"]);
  const repos = await tab("run --repo ", daemon.fetch);
  assert.deepEqual(repos.values, ["mission-control", "other-repo"]);
  assert.equal(repos.files, true, "a repository may also be a path");
  assert.deepEqual((await tab("run --kind ", daemon.fetch)).values, ["ship", "scout"]);
  // Sessions: live ones only, by call sign or session name; tasks by call sign or title.
  assert.deepEqual((await tab("kill ", daemon.fetch)).values, ["Granite", "pi 200"]);
  assert.deepEqual((await tab("complete g", daemon.fetch)).values, ["Granite"]);
  assert.deepEqual((await tab("open ", daemon.fetch)).values, ["Granite", "pi 200", "Basalt", "Dependency Watcher"]);
  assert.deepEqual((await tab("run --depends-on ", daemon.fetch)).values, ["Granite", "Basalt"]);
});

// ---- 5. a daemon that is down, slow or has headless mode off ----

test("with the fake daemon not answering, completion returns static candidates within the timeout and writes nothing to stderr (criterion 5)", async () => {
  // A client that never answers and ignores its abort signal: only the deadline can end the wait.
  const silent: NonNullable<CliIo["fetch"]> = () => new Promise<Response>(() => {});
  const started = Date.now();
  const kinds = await tab("run --kind ", silent, { MCTL_COMPLETION_TIMEOUT_MS: "100" });
  assert.ok(Date.now() - started < 1500, "returned within the deadline");
  assert.equal(kinds.code, 0);
  assert.equal(kinds.err, "");
  assert.deepEqual(kinds.values, [...TASK_KINDS]);

  const workflows = await tab("run --after-work ", silent, { MCTL_COMPLETION_TIMEOUT_MS: "100" });
  assert.deepEqual(workflows.values, [AFTER_WORK_NONE, AFTER_WORK_DEFAULT]);
  assert.equal(workflows.err, "");

  const commands = await tab("", silent, { MCTL_COMPLETION_TIMEOUT_MS: "100" });
  assert.deepEqual(commands.values.filter((v) => v !== "help").sort(), COMMANDS.filter((c) => c.implemented).map((c) => c.name).sort());
  assert.equal(commands.err, "");
});

test("an unreachable daemon, a refused token, headless mode off and an unreadable answer each fall back quietly", async () => {
  const cases: Record<string, NonNullable<CliIo["fetch"]>> = {
    down: async () => { throw new TypeError("fetch failed"); },
    refused: async () => Response.json({ error: "unauthorized" }, { status: 401 }),
    "headless off": async () => Response.json({ error: "This feature is disabled.", feature: "headless-mode" }, { status: 404 }),
    unreadable: async () => new Response("<html>", { status: 200 }),
    "wrong shape": async () => Response.json({ providers: "nope" }),
  };
  for (const [name, fetch] of Object.entries(cases)) {
    const r = await tab("run --agent codex --kind ", fetch);
    assert.equal(r.code, 0, name);
    assert.equal(r.err, "", name);
    assert.deepEqual(r.values, [...TASK_KINDS], name);
    const models = await tab("run --model ", fetch);
    assert.deepEqual(models.values, [], name);
    assert.equal(models.err, "", name);
    assert.deepEqual((await tab("ls --state ", fetch)).values, [...SESSION_ROW_STATES], name);
  }
});

test("a malformed request never prints an error or fails", async () => {
  for (const words of [["completion", "candidates"], ["completion", "candidates", "--"], ["completion", "candidates", "--", "nope", "--zzz", ""], ["completion", "candidates", "--", "run", "--model", "--agent", ""]]) {
    const h = harness();
    assert.equal(await runCli(words, h.io), 0, words.join(" "));
    assert.equal(h.err.join(""), "");
  }
});

test("candidate text is one tab-separated line each, with no stray tab or newline from a name", async () => {
  const text = renderCandidates({ files: true, candidates: [{ value: "a", description: "x" }, { value: "b" }] });
  assert.equal(text, "@files\na\tx\nb\n");
  const messy = { ...SESSIONS.sessions[0]!, name: "two\twords\nhere", callSign: undefined, sessionName: "two\twords\nhere" };
  const fetch: NonNullable<CliIo["fetch"]> = async (url) => (url.includes("/sessions") ? Response.json({ sessions: [messy] }) : new Response("{}", { status: 404 }));
  const r = await tab("kill ", fetch);
  // A name with a tab or newline cannot be typed back, so the session id, which `mctl open` matches first, stands in.
  assert.deepEqual(r.values, [messy.sessionId]);
});
