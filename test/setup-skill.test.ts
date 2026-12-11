import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { frontmatterBlock, parseFrontmatter, readCatalog } from "../src/server/skills/catalog.ts";
import { MEMORY_INDEX_PATH, MEMORY_REFERENCE_MARKER } from "../src/shared/memory.ts";
import { SHAPING_LIFECYCLE_POINTS } from "../src/shared/shaping-registry.ts";
import { tempDir } from "./temp-root.mjs";

// Instruction-contract guards for the shipped setup skill (FR-03 phase 1). They pin what the
// skill promises against the contracts it shares with code and with the other skills: the
// memory marker the retro and the daemon look for, the flat facts shape the repository-files
// gatherer reads, and the routing metadata the context MCP's catalog states. They do not
// evaluate a model's compliance.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = join(root, "skills/setup");
const skillText = readFileSync(join(skillDir, "SKILL.md"), "utf8");

function skillFiles(dir = skillDir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? skillFiles(join(dir, entry.name)) : [join(dir, entry.name)]);
}

const FACT_KEYS = ["archetype", "api_style", "language", "framework", "domain", "sub_domain"];
const POINTER =
  "Read .agents/memory/MEMORY.md (this repository's agent memory) before starting work, and load the lessons relevant to your task.";

test("setup is in the shipped catalog as a triggered skill named by its catalog id", () => {
  const skill = readCatalog().skills.find((s) => s.id === "setup");
  assert.ok(skill, "setup should be in the catalog");
  assert.equal(skill.name, "setup");
  assert.equal(skill.category, "repository");
  assert.equal(skill.enforcement, "triggered");
  for (const phrase of ["AGENTS.md", ".agents/repo-facts.json", ".agents/memory"]) {
    assert.ok(skill.description.includes(phrase), `the description names ${phrase}`);
  }
  // `setup` is a generic word, so the trigger says what it is not for.
  assert.match(skill.description, /Not for installing dependencies or configuring a development environment\./);
});

test("the frontmatter reads the same through a real YAML parser and through the catalog reader", () => {
  // Claude and Codex parse frontmatter as YAML, and the catalog reads it with its own narrow
  // parser. A plain scalar holding ": " or " #" would read differently in the two.
  const block = frontmatterBlock(skillText);
  assert.ok(block);
  const yaml = parseYaml(block) as {
    name: string;
    description: string;
    metadata: { mission: Record<string, string>; routing: Record<string, string> };
  };
  const narrow = parseFrontmatter(block);
  const metadata = narrow.get("metadata") as Map<string, Map<string, string>>;
  assert.equal(yaml.name, narrow.get("name"));
  assert.equal(yaml.description, narrow.get("description"));
  for (const group of ["mission", "routing"] as const) {
    for (const [key, value] of Object.entries(yaml.metadata[group])) {
      assert.equal(metadata.get(group)?.get(key), value, `metadata.${group}.${key}`);
    }
  }
});

test("the routing metadata states FR-03 section 6 and is never routed for the current task", () => {
  const routing = (parseFrontmatter(frontmatterBlock(skillText) ?? "").get("metadata") as Map<string, Map<string, string>>)
    .get("routing");
  assert.ok(routing, "metadata.routing is present");
  assert.equal(
    routing.get("applies_when"),
    "The repository has no AGENTS.md, no facts file or no `.agents/memory/` layout, or the facts are older than the standards version, or the user asks to set up or refine the repository.",
  );
  assert.equal(routing.get("inputs"), "repository path; optional existing AGENTS.md files");
  // Run on request or as the setup task. A value outside the route stage's lifecycle points is
  // recorded and not used, so shaping never announces setup inside someone else's task.
  assert.equal(routing.get("lifecycle_point"), "on-request");
  assert.ok(!(SHAPING_LIFECYCLE_POINTS as readonly string[]).includes(routing.get("lifecycle_point") ?? ""));
  // The body says the same, so a reader without the frontmatter sees when it applies.
  const when = skillText.slice(skillText.indexOf("## When this applies"), skillText.indexOf("## What you produce"));
  assert.match(when, /no `AGENTS\.md`, no `\.agents\/repo-facts\.json`, or no `\.agents\/memory\/`/);
  assert.match(when, /older than the standards version/);
  assert.match(when, /Inputs: the repository path/);
});

test("the skill text is harness-neutral: no Mission Control tool or product names", () => {
  const sources = [
    ...readdirSync(join(root, "src/mcp")).filter((f) => f.endsWith(".ts")).map((f) => join(root, "src/mcp", f)),
    join(root, "src/server/mission-mcp.ts"),
  ];
  const tools = new Set(sources.flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!)));
  assert.ok(tools.has("request_input") && tools.has("request_plan_decisions"), "the tool list was read");
  for (const file of skillFiles()) {
    const text = readFileSync(file, "utf8");
    const name = relative(root, file);
    for (const tool of tools) assert.ok(!new RegExp(`\\b${tool}\\b`).test(text), `${name} names ${tool}`);
    assert.doesNotMatch(text, /Mission Control|mcp__/, name);
  }
});

test("the memory layout matches the convention the daemon and the retro share", () => {
  // The pointer is FR-06's decided sentence, and it carries the marker that makes it idempotent.
  assert.ok(skillText.includes(POINTER), "SKILL.md states the pointer word for word");
  assert.ok(POINTER.includes(MEMORY_REFERENCE_MARKER));
  assert.ok(skillText.includes(`look for the text \`${MEMORY_REFERENCE_MARKER}\``), "the presence check is the marker, not the sentence");
  assert.match(skillText, /Present means\s+done: change nothing/);
  const template = readFileSync(join(skillDir, "references/agents-md.md"), "utf8");
  assert.ok(template.includes(POINTER), "the AGENTS.md template carries the same pointer");

  // The header-only index is the first line the retro writes under.
  assert.ok(skillText.includes(`\`${MEMORY_INDEX_PATH}\` does not exist, create it holding exactly one\n   line, \`# Memory index\``));
  const retro = readFileSync(join(root, "skills/retro/SKILL.md"), "utf8");
  assert.match(retro, /```markdown\n# Memory index\n/);
  assert.ok(retro.includes(`marker string \`${MEMORY_REFERENCE_MARKER}\``), "the retro looks for the same marker");

  // Setup never writes a lesson and never edits CODEOWNERS.
  assert.match(skillText, /Setup creates it empty, and never writes a lesson\./);
  assert.match(skillText, /\*\*`CODEOWNERS`\.\*\* Never edit it\./);
});

test("the facts example is the flat shape the repository-files gatherer reads", () => {
  const example = /```json\n([\s\S]*?)\n```/.exec(skillText)?.[1];
  assert.ok(example, "SKILL.md shows the facts file");
  const facts = JSON.parse(example) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(facts), Object.prototype);
  const keys = Object.keys(facts);
  assert.deepEqual(keys, FACT_KEYS.filter((key) => keys.includes(key)), "known keys, in table order");
  for (const value of Object.values(facts)) {
    const ok = typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string"));
    assert.ok(ok, "each value is a string or a list of strings");
  }
  // The table names exactly the content profile's six fact names, in order.
  const table = skillText.slice(skillText.indexOf("| Key |"), skillText.indexOf("Values are the folder names"));
  assert.deepEqual([...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]), FACT_KEYS);
  assert.match(skillText, /Never write `""`, `null`,\n  `\[\]` or `"unknown"`\./);
});

test("the skill leaves its changes in the working tree and covers one package at most", () => {
  assert.match(skillText, /\*\*Leave the changes in the working tree\.\*\* Do not commit, push, create a branch or open a\n  pull request\./);
  assert.match(skillText, /2\. Do not commit, push, create a branch or open a pull request\./);
  assert.match(skillText, /the run covers the root and \*\*one\*\* package, and the user chooses which one/);
  assert.match(skillText, /Never walk every package\./);
  assert.match(skillText, /do not write a facts file for a package/);
  assert.match(skillText, /never edit `CODEOWNERS`, CI configuration, other\nagents' rule files, or source code/);
});

test("round 1 asks at most three questions, and the one that does not fit opens round 2", () => {
  const step4 = skillText.slice(skillText.indexOf("## 4. Ask the user"), skillText.indexOf("## 5. "));
  const round1 = step4.slice(step4.indexOf("**Round 1, always.**"), step4.indexOf("**Round 2, only if needed.**"));
  assert.match(step4, /the facts table is\none, and so is a list of conflicts/);
  assert.match(round1, /Ask these in order, and stop at three:/);
  assert.deepEqual([...round1.matchAll(/^ {2}(\d)\. /gm)].map((m) => m[1]), ["1", "2", "3", "4"]);
  assert.match(round1, /When 1 to 3 all\n {5}apply, there is no room for this one: it is the first question of round 2\./);
  assert.match(step4, /\*\*Round 2, only if needed\.\*\* Ask these in order, and stop at three: the conflicts list,\n {2}if round 1 had no room for it;/);
  assert.match(step4, /\*\*At most three questions a round, and at most three rounds\.\*\*/);
});

test("every relative link in the skill resolves", () => {
  for (const file of skillFiles().filter((f) => f.endsWith(".md"))) {
    // Fenced blocks and inline code hold templates and formats, not links.
    const text = readFileSync(file, "utf8").replace(/````[\s\S]*?````|```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target!)) continue;
      const [path, anchor] = target!.split("#");
      const resolved = path ? join(dirname(file), path) : file;
      assert.ok(existsSync(resolved), `${relative(root, file)} links to ${target}`);
      if (anchor) {
        const headings = readFileSync(resolved, "utf8").split("\n").filter((l) => /^#{1,6} /.test(l))
          .map((l) => l.replace(/^#+ /, "").toLowerCase().replace(/[`*]/g, "").replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, ""));
        assert.ok(headings.includes(anchor), `${relative(root, file)} links to #${anchor}`);
      }
    }
  }
});

test("the skill's staleness command reports an uncommitted facts file as never committed", () => {
  const command = /```sh\n(git log -1 --format=%cI -- \.agents\/repo-facts\.json)\n```/.exec(skillText)?.[1];
  assert.ok(command, "SKILL.md states the command in a fenced sh block");
  const dir = tempDir("mission-setup-skill-");
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@test");
    git("config", "user.name", "t");
    mkdirSync(join(dir, ".agents"));
    writeFileSync(join(dir, ".agents/repo-facts.json"), '{\n  "language": "go"\n}\n');
    writeFileSync(join(dir, "README.md"), "# r\n");
    git("add", "README.md");
    git("commit", "-qm", "readme");
    assert.equal(execFileSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" }), "", "never committed prints nothing");
    git("add", ".agents/repo-facts.json");
    execFileSync("git", ["-C", dir, "commit", "-qm", "facts"], {
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-01T09:00:00Z" },
    });
    const printed = execFileSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" }).trim();
    assert.equal(new Date(printed).toISOString(), "2026-12-01T09:00:00.000Z", "the committer date, comparable with a release date");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the skill's prose follows the repository's no em dash rule", () => {
  for (const file of skillFiles()) assert.ok(!readFileSync(file, "utf8").includes("—"), relative(root, file));
});
