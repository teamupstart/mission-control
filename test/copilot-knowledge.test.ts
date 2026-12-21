import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Copilot's knowledge pack (docs/copilot.md#knowledge-pack): the committed digest is exactly what
// regenerating produces, every recipe cites a heading that exists, each section keeps its budget,
// and the whole keeps the 45,000-token cap.

const root = resolve(import.meta.dirname, "..");
const {
  COPILOT_RECIPE_RANGE, CopilotKnowledgeError, readCopilotManifest, readCopilotRecipes, renderCopilotDocsIndex,
  renderCopilotKnowledge, residentLoopLine,
} = await import("../scripts/copilot-knowledge.ts");
const { COPILOT_DIGEST, COPILOT_DIGEST_HASH } = await import("../src/server/copilot/knowledge.generated.ts");
const { COPILOT_BYTES_PER_TOKEN, COPILOT_DIGEST_TOKEN_CAP, CopilotDocsIndexSchema, estimateCopilotTokens } = await import("../src/shared/copilot.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
const { anchors } = await import("../scripts/doc-anchors.mjs");

const fixtures: string[] = [];
after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway repository holding only the files a manifest names. */
function fixtureRoot(files: Record<string, string>): string {
  const dir = tempDir("mission-copilot-knowledge-");
  fixtures.push(dir);
  mkdirSync(join(dir, "docs"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

test("the committed module is exactly what `npm run copilot-knowledge` produces", () => {
  const knowledge = renderCopilotKnowledge();
  assert.equal(
    readFileSync(join(root, "src", "server", "copilot", "knowledge.generated.ts"), "utf8"),
    knowledge.module,
    "run `npm run copilot-knowledge` and commit the result",
  );
  assert.equal(COPILOT_DIGEST, knowledge.digest);
  assert.equal(COPILOT_DIGEST_HASH, knowledge.hash);
  assert.match(COPILOT_DIGEST_HASH, /^[0-9a-f]{64}$/);
  // Keep COPILOT_DIGEST multi-line so doc/registry edits produce small line diffs instead of
  // replacing a single ~135 KB line.
  const lines = knowledge.module.split("\n");
  assert.ok(lines.length > 100, `expected multi-line module, got ${lines.length} lines`);
  assert.ok(lines.every((line) => Buffer.byteLength(line) < 4_000), "no single line in knowledge.generated.ts exceeds 4 KB");
});

test("the digest sits between 30,000 and 45,000 estimated tokens, every section inside its budget", () => {
  const knowledge = renderCopilotKnowledge();
  assert.ok(knowledge.tokens >= 30_000 && knowledge.tokens <= COPILOT_DIGEST_TOKEN_CAP, `${knowledge.tokens} estimated tokens`);
  assert.equal(knowledge.tokens, estimateCopilotTokens(COPILOT_DIGEST));
  const manifest = readCopilotManifest();
  assert.deepEqual(knowledge.sections.map((section) => section.id), manifest.sections.map((section) => section.id));
  for (const section of knowledge.sections) assert.ok(section.tokens <= section.budgetTokens, section.id);
  // The app version is added at launch (Phase 2), so a release bump never makes the module stale.
  assert.doesNotMatch(COPILOT_DIGEST, /SERVICE_VERSION|"version": "\d/);
});

test("rendering is deterministic", () => {
  const first = renderCopilotKnowledge();
  const second = renderCopilotKnowledge();
  assert.equal(first.module, second.module);
  assert.deepEqual(renderCopilotDocsIndex(), renderCopilotDocsIndex());
});

test("every recipe is steps ending in a citation that resolves in the docs and in the docs index", () => {
  const problems: string[] = [];
  const recipes = readCopilotRecipes(root, problems);
  assert.deepEqual(problems, []);
  assert.ok(recipes.length >= COPILOT_RECIPE_RANGE.min && recipes.length <= COPILOT_RECIPE_RANGE.max, `${recipes.length} recipes`);
  const keys = new Set(renderCopilotDocsIndex().sections.map((section) => section.key));
  for (const recipe of recipes) {
    assert.ok(recipe.citations.length > 0, recipe.file);
    for (const citation of recipe.citations) assert.ok(keys.has(citation), `${recipe.file} cites ${citation}, which the docs index lacks`);
  }
});

test("a recipe citing an anchor the docs no longer have fails the build", () => {
  const dir = fixtureRoot({
    "docs/guide.md": "# Guide\n\n## Turning it on\n\nSwitch it on.\n",
    "copilot/recipes/good.md": "# How do I turn it on?\n\n1. Switch it on.\n\nSource: docs/guide.md#turning-it-on\n",
    "copilot/recipes/stale.md": "# How do I turn it off?\n\n1. Switch it off.\n\nSource: docs/guide.md#turning-it-off\n",
  });
  const problems: string[] = [];
  readCopilotRecipes(dir, problems);
  assert.deepEqual(problems, ["copilot/recipes/stale.md: docs/guide.md#turning-it-off is not an anchor in docs/guide.md"]);
  assert.throws(
    () => renderCopilotKnowledge({ root: dir, manifest: { sections: [{ id: "recipes", title: "Recipes", budgetTokens: 1_000, source: { recipes: "copilot/recipes" } }] } }),
    (error: unknown) => error instanceof CopilotKnowledgeError
      && error.problems.some((problem) => problem.includes("turning-it-off is not an anchor")),
  );
});

test("recipe citations follow the docs index's anchors: fenced lines are not headings, repeats take -1", () => {
  const guide = "# Guide\n\n## Install\n\n```sh\n# install the app\nnpm install\n```\n\n## Install\n\nAgain.\n";
  const dir = fixtureRoot({
    "docs/guide.md": guide,
    "copilot/recipes/repeat.md": "# How do I install it again?\n\n1. Install.\n\nSource: docs/guide.md#install-1\n",
    "copilot/recipes/fenced.md": "# How do I install the app?\n\n1. Install.\n\nSource: docs/guide.md#install-the-app\n",
  });
  const problems: string[] = [];
  readCopilotRecipes(dir, problems);
  assert.deepEqual(problems, ["copilot/recipes/fenced.md: docs/guide.md#install-the-app is not an anchor in docs/guide.md"]);
  const keys = new Set(CopilotDocsIndexSchema.parse(renderCopilotDocsIndex(dir)).sections.map((section) => section.key));
  assert.ok(keys.has("docs/guide.md#install-1"));
  assert.ok(!keys.has("docs/guide.md#install-the-app"));
  assert.deepEqual([...anchors(`${guide}<a id="custom"></a>\n`)].sort(), ["custom", "guide", "install", "install-1"]);
});

test("an intro stops at the first subheading, never at a `#` line inside fenced code", () => {
  const dir = fixtureRoot({
    "docs/guide.md": "# Guide\n\n## Setup\n\nRun this:\n\n```sh\n# install the app\nnpm install\n```\n\nThen open it.\n\n### Details\n\nNot in the intro.\n",
  });
  const { digest } = renderCopilotKnowledge({
    root: dir,
    manifest: { sections: [{ id: "setup", title: "Setup", budgetTokens: 1_000, source: { doc: "docs/guide.md", anchors: [{ anchor: "setup", intro: true }] } }] },
  });
  assert.match(digest, /```sh\n# install the app\nnpm install\n```\n\nThen open it\./);
  assert.doesNotMatch(digest, /Not in the intro/);
});

test("the docs map labels each guide as docs/README.md links it, else by its first level-1 heading", () => {
  const dir = fixtureRoot({
    "docs/README.md": "# Docs\n\n- [User interface](ui.md): every screen.\n",
    "docs/ui.md": "# Dialog keyboard actions\n\nText.\n\n# The Line\n\nMore.\n",
    "docs/notes.md": "## Aside\n\n# Spike notes\n\nText.\n",
  });
  const { digest } = renderCopilotKnowledge({
    root: dir,
    manifest: { sections: [{ id: "docs", title: "Docs", budgetTokens: 1_000, source: { registry: "docs" } }] },
  });
  assert.match(digest, /- `docs\/ui\.md`: User interface\n/);
  assert.match(digest, /- `docs\/notes\.md`: Spike notes\n/);
});

test("a section over its budget fails, naming the section", () => {
  const dir = fixtureRoot({ "docs/guide.md": `# Guide\n\n${"A long paragraph about the guide. ".repeat(40)}\n` });
  assert.throws(
    () => renderCopilotKnowledge({ root: dir, manifest: { sections: [{ id: "guide", title: "Guide", budgetTokens: 50, source: { doc: "docs/guide.md", anchors: ["guide"] } }] } }),
    (error: unknown) => error instanceof CopilotKnowledgeError
      && error.problems.length === 1 && /^section "guide" is \d+ estimated tokens, over its budget of 50$/.test(error.problems[0]!),
  );
});

test("a digest over the 45,000-token cap fails even when every section keeps its budget", () => {
  // Two sections of about 25,000 estimated tokens each, each under a 30,000 budget.
  const body = "Every word of this sentence is filler for the cap test. ".repeat(1_600);
  const dir = fixtureRoot({ "docs/big.md": `# Big\n\n## First\n\n${body}\n\n## Second\n\n${body}\n` });
  const manifest = {
    sections: [
      { id: "first", title: "First", budgetTokens: 30_000, source: { doc: "docs/big.md", anchors: ["first"] } },
      { id: "second", title: "Second", budgetTokens: 30_000, source: { doc: "docs/big.md", anchors: ["second"] } },
    ],
  };
  assert.throws(
    () => renderCopilotKnowledge({ root: dir, manifest }),
    (error: unknown) => error instanceof CopilotKnowledgeError
      && error.problems.length === 1 && /^the digest is \d+ estimated tokens, over the cap of 45000$/.test(error.problems[0]!),
  );
});

test("a missing doc or heading fails rather than rendering an empty section", () => {
  const dir = fixtureRoot({ "docs/guide.md": "# Guide\n\nText.\n" });
  assert.throws(
    () => renderCopilotKnowledge({
      root: dir,
      manifest: { sections: [
        { id: "gone", title: "Gone", budgetTokens: 100, source: { doc: "docs/gone.md" } },
        { id: "renamed", title: "Renamed", budgetTokens: 100, source: { doc: "docs/guide.md", anchors: ["old-heading"] } },
      ] },
    }),
    (error: unknown) => error instanceof CopilotKnowledgeError && error.problems.length === 2,
  );
});

// Measured once, by hand, against Claude's tokenizer (Opus 5.5, December 2026): the input-token
// growth of one request whose only new content was this file's exact bytes, less that request's
// own output and the framing a one-character control result added. Tests never call a tokenizer.
const FIXTURE_MEASURED_TOKENS = 2_761;

// This pins the divisor against that one measurement. It cannot notice the real tokenizer drifting,
// or the digest's text drifting from the fixture's density: re-measure when either is in doubt.
test("the divisor is pinned at three bytes a token, which does not undercount the hand-measured fixture", () => {
  const fixture = readFileSync(join(root, "test", "fixtures", "copilot-token-fixture.md"), "utf8");
  const estimate = estimateCopilotTokens(fixture);
  assert.equal(COPILOT_BYTES_PER_TOKEN, 3);
  assert.equal(estimate, Math.ceil(Buffer.byteLength(fixture) / 3));
  assert.ok(estimate >= FIXTURE_MEASURED_TOKENS, `estimate ${estimate} undercounts the measured ${FIXTURE_MEASURED_TOKENS}`);
  const error = (estimate - FIXTURE_MEASURED_TOKENS) / FIXTURE_MEASURED_TOKENS;
  assert.ok(error <= 0.15, `estimate ${estimate} is ${(error * 100).toFixed(1)}% over ${FIXTURE_MEASURED_TOKENS}`);
});

// The rolling iteration and spend caps hold only loop wakes (docs/residents.md#on-call-residents),
// so Copilot must never tell anyone an on-call resident's spending is capped.
const CAP_CLAIM = /\$\d[\d,.]*\s+(?:spend\s+)?cap|spend cap is/i;

test("a built-in resident's line states a spend cap only when the resident loops", () => {
  const lines = COPILOT_DIGEST.split("\n");
  for (const { id, settings } of BUILTIN_RESIDENTS) {
    const line = lines.find((candidate) => candidate.startsWith(`- **${settings.identity.name}** (\`${id}\`)`));
    assert.ok(line, `${id} has a line in the residents section`);
    if (settings.loop.enabled) {
      if (settings.loop.spendCapUsd != null) assert.match(line, new RegExp(`\\$${settings.loop.spendCapUsd} spend cap per rolling 24 hours`));
      continue;
    }
    assert.match(line, /no iteration or spend cap applies/, line);
    const claims = line.split(/(?<=\.)\s+/).filter((sentence) => CAP_CLAIM.test(sentence));
    for (const sentence of claims) assert.match(sentence, /copy you put on a loop/, `${id}: "${sentence}" states a cap an on-call resident does not have`);
  }
  assert.equal(residentLoopLine({ enabled: false, spendCapUsd: 40 }),
    "On call: acts only when you talk to it after its opening turn, so no iteration or spend cap applies. A copy you put on a loop keeps its $40 spend cap per rolling 24 hours.");
  assert.equal(residentLoopLine({ enabled: true, spendCapUsd: null }), "Loops on its own schedule, with no spend cap.");
});

test("a recipe that names an on-call built-in states its cap only for a copy on a loop", () => {
  const onCall = BUILTIN_RESIDENTS.filter(({ settings }) => !settings.loop.enabled).map(({ settings }) => settings.identity.name);
  assert.ok(onCall.length > 0, "a built-in ships on call");
  const recipes = readCopilotRecipes(root, []);
  for (const recipe of recipes) {
    if (!onCall.some((name) => recipe.markdown.includes(name))) continue;
    const sentences = recipe.markdown.replace(/\n(?!\n)/g, " ").split(/(?<=\.)\s+/);
    for (const sentence of sentences.filter((candidate) => CAP_CLAIM.test(candidate))) {
      assert.match(sentence, /copy you put on a loop/, `${recipe.file}: "${sentence}" states a cap an on-call resident does not have`);
    }
  }
});

test("the docs index keys every heading of every docs/*.md once, and holds each document once", () => {
  const index = CopilotDocsIndexSchema.parse(renderCopilotDocsIndex());
  const keys = index.sections.map((section) => section.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.includes("docs/dispatch-and-backlog.md#task-kinds"));
  assert.ok(keys.includes("docs/copilot.md#knowledge-pack"));
  const voice = readFileSync(join(root, "docs", "voice.md"), "utf8");
  const own = index.sections.filter((section) => section.path === "docs/voice.md").map((section) => section.text).join("\n");
  // Every heading's own text, end to end, is the document: nothing nested is stored twice.
  assert.equal(own.replace(/\s+/g, ""), voice.slice(voice.indexOf("# ")).replace(/\s+/g, ""));
});
