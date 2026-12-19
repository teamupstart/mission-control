import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_TYPES } from "../src/shared/types.ts";
import { capabilitiesFor } from "../src/shared/harness-capabilities.ts";
import { artifactPublishState } from "../src/web/lib/artifactPublish.ts";

const REPORT = "docs/reports/auth-flow/report.html";

function session(overrides: Record<string, unknown> = {}) {
  return {
    agent: "claude" as const,
    runtime: "sdk" as const,
    terminals: [],
    pipeline: null,
    ...overrides,
  };
}

test("a Claude session is asked to create a Claude artifact from the exact file, unchanged, without naming a tool", () => {
  const state = artifactPublishState(session(), REPORT, false);
  assert.equal(state.ok, true);
  if (!state.ok) return;
  assert.equal(state.label, "Claude artifact");
  assert.match(state.prompt, /^Publish docs\/reports\/auth-flow\/report\.html as a Claude artifact\./);
  // The exact file, from its path: the property to look for, not a tool to call.
  assert.match(state.prompt, /from the file at exactly that path/);
  assert.match(state.prompt, /reads the file from its path, not one that takes the page's text as an argument/);
  assert.match(state.prompt, /never create the artifact by pasting, retyping or copying the file's content/);
  // Unchanged.
  assert.match(state.prompt, /do not edit, rewrite, reformat, regenerate or copy it first/);
  assert.match(state.prompt, /do not add or change any content/);
  // The stop rule applies only to a session with no way at all to create a Claude artifact.
  assert.match(
    state.prompt,
    /If this session has no way at all to create a Claude artifact, say so and stop without publishing anything else/,
  );
  assert.match(state.prompt, /Reply with the artifact's claude\.ai link\.$/);
});

/**
 * Everything in a publish prompt that reads as the name of a tool, server or function: code
 * spans, `mcp__` names, snake_case and camelCase identifiers, MCP or server mentions, "the
 * <word> tool", "tool called ...", and any capitalised word that does not start a sentence
 * (a proper name such as `Artifact` or `Publish`, but not "Claude"). The whole prompt is
 * examined, first line included; only the exact file path it was given is removed first,
 * since a path may legitimately look like an identifier.
 */
function namedTools(prompt: string, path: string): string[] {
  const body = prompt.split(path).join("").trim();
  const found: string[] = [];
  for (const pattern of [
    /`[^`]*`/g,
    /\bmcp__\S+/g,
    /\b[a-z0-9]+_[a-z0-9_]+\b/g,
    /\b[a-z]+[A-Z][A-Za-z]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z]*\b/g,
    /\b(?:MCP|server|function|plugin)\b/gi,
    /\bthe [\w-]+ tools?\b/gi,
    /\btools? (?:called|named)\b/gi,
  ]) {
    found.push(...(body.match(pattern) ?? []));
  }
  for (const sentence of body.split(/(?<=[.!?:])\s+/)) {
    for (const word of sentence.split(/\s+/).slice(1)) {
      const bare = word.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
      if (/^[A-Z][A-Za-z]*$/.test(bare) && bare !== "Claude") found.push(bare);
    }
  }
  return found;
}

/**
 * Every word the Claude publish prompt uses. Patterns can only recognise a tool name by its
 * shape, and a plain lowercase word such as "upload" has none, so the prompt is held to a
 * closed vocabulary instead: a word that is not listed fails until someone adds it here,
 * which is the moment to ask whether it names a tool. The words are compared lowercased,
 * with surrounding punctuation stripped.
 */
const PROMPT_VOCABULARY = new Set(
  (
    "publish as a claude artifact create the from file at exactly that path using whichever of " +
    "your available tools creates local choose tool reads its not one takes page's text an " +
    "argument and never by pasting retyping or copying file's content it is do edit rewrite " +
    "reformat regenerate copy first add change any if this session has no way all to say so " +
    "stop without publishing anything else reply with artifact's claude.ai link"
  ).split(" "),
);

/** The words of a prompt, minus its file path, that are not in PROMPT_VOCABULARY. */
function unknownWords(prompt: string, path: string): string[] {
  return prompt
    .split(path)
    .join(" ")
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[,.:;]+|[,.:;]+$/g, ""))
    .filter((word) => word !== "" && !PROMPT_VOCABULARY.has(word));
}

test("the Claude publish prompt names no tool, so an equivalent under another name is not 'unavailable'", () => {
  // 2026-12-18: a session with an artifacts MCP server's publish-from-file tool read "the
  // Artifact tool is not available" literally, stopped and published nothing.
  const state = artifactPublishState(session(), REPORT, false);
  assert.equal(state.ok, true);
  if (!state.ok) return;
  assert.deepEqual(namedTools(state.prompt, REPORT), []);
  assert.deepEqual(unknownWords(state.prompt, REPORT), []);
  // The first line is part of that: a path that looks like an identifier is not a tool name.
  const oddPath = "docs/reports/My_Report.v2/reportFinal.html";
  const odd = artifactPublishState(session(), oddPath, false);
  assert.equal(odd.ok, true);
  if (odd.ok) {
    assert.deepEqual(namedTools(odd.prompt, oddPath), []);
    assert.deepEqual(unknownWords(odd.prompt, oddPath), []);
  }
  assert.doesNotMatch(state.prompt, /\bArtifact tool\b|file_path|publish_files|publish_version/);
  // The stop rule is no longer conditional on a tool by name.
  assert.doesNotMatch(state.prompt, /is not available/);
});

test("a prompt that tells the session which tool to call is caught, whatever the tool is named", () => {
  // The check above is only as good as the detector, so each plausible way of naming another
  // tool must make it fail.
  const state = artifactPublishState(session(), REPORT, false);
  assert.equal(state.ok, true);
  if (!state.ok) return;
  for (const instruction of [
    "Call the Artifacts tool with the path.",
    "Use the publish_files tool.",
    "Use mcp__claude-artifacts__publish_files.",
    "Call PublishFiles with the path.",
    "Call Publish with the path.",
    "Use the artifacts MCP server.",
    "Run the `publish` command.",
    "Use the publish tool.",
    "Use the tool called share.",
  ]) {
    assert.notDeepEqual(namedTools(`${state.prompt}\n\n${instruction}`, REPORT), [], instruction);
  }
  // The first line is examined too: the path is allowed there, a tool is not.
  const firstLine = state.prompt.split("\n")[0]!;
  assert.deepEqual(namedTools(firstLine, REPORT), []);
  for (const mutated of [
    `${firstLine} Use the publish tool.`,
    `Publish ${REPORT} with the Artifacts tool as a Claude artifact.`,
    `Publish ${REPORT} as a Claude artifact using mcp__claude-artifacts__publish_files.`,
    `Publish ${REPORT} as a Claude artifact via PublishFiles.`,
  ]) {
    assert.notDeepEqual(namedTools(state.prompt.replace(firstLine, mutated), REPORT), [], mutated);
  }
});

test("a lowercase tool name, which has no identifier shape, is caught by the closed vocabulary", () => {
  // "Call upload." has no code span, underscore, capital, "tool" or "server" for a pattern to
  // find, and it leaves the other prompt assertions passing. Each mutation below edits the
  // generated prompt itself, so the check is shown to reject the real text.
  const state = artifactPublishState(session(), REPORT, false);
  assert.equal(state.ok, true);
  if (!state.ok) return;
  const closing = "\n\nReply with the artifact's claude.ai link.";
  assert.ok(state.prompt.endsWith(closing));
  const cases: [string, string, string[]][] = [
    ["a new instruction before the closing reply", state.prompt.replace(closing, `\n\nCall upload.${closing}`), ["call", "upload"]],
    [
      "a name appended to an existing sentence",
      state.prompt.replace("from a local file.", "from a local file via upload."),
      ["via", "upload"],
    ],
    [
      "a name on the first line",
      state.prompt.replace("as a Claude artifact.", "as a Claude artifact with share."),
      ["share"],
    ],
  ];
  for (const [label, mutated, added] of cases) {
    assert.notEqual(mutated, state.prompt, `${label} changed the prompt`);
    assert.deepEqual(unknownWords(mutated, REPORT), added, label);
    // The shape patterns alone miss every one of these, which is why the vocabulary exists.
    assert.deepEqual(namedTools(mutated, REPORT), [], label);
  }
});

test("Markdown and .htm sources publish; other files say which types can", () => {
  assert.equal(artifactPublishState(session(), "notes/Plan.MD", false).ok, true);
  assert.equal(artifactPublishState(session(), "site/index.htm", false).ok, true);
  assert.deepEqual(artifactPublishState(session(), "src/server/auth.ts", false), {
    ok: false,
    label: "Claude artifact",
    reason: "Only .html, .htm and .md files can be published as a Claude artifact",
  });
});

test("Codex and Pi sessions name why they cannot publish, whatever the file", () => {
  const codex = artifactPublishState(session({ agent: "codex" }), REPORT, false);
  assert.equal(codex.ok, false);
  if (!codex.ok) assert.match(codex.reason, /^Codex cannot publish files from a session/);
  const pi = artifactPublishState(session({ agent: "pi" }), REPORT, false);
  assert.equal(pi.ok, false);
  if (!pi.ok) assert.match(pi.reason, /^Pi has no tool/);
});

test("every harness declares a publishing answer, and a publisher declares a prompt", () => {
  for (const agent of AGENT_TYPES) {
    const spec = capabilitiesFor(agent).artifactPublishing;
    if (spec.publishes) {
      assert.ok(spec.sourceExtensions.length > 0, `${agent} lists its source types`);
      assert.ok(spec.prompt(REPORT).includes(REPORT), `${agent} names the file in its prompt`);
    } else {
      assert.ok(spec.unavailable.length > 0, `${agent} says why it cannot publish`);
    }
  }
});

test("a session that cannot take a turn, or a file with unsaved edits, is refused with a reason", () => {
  assert.deepEqual(artifactPublishState(session({ runtime: "terminal" }), REPORT, false), {
    ok: false,
    label: "Claude artifact",
    reason: "This session has no pane to send a publish request to",
  });
  const engine = artifactPublishState(
    session({ pipeline: { runId: "run-1" } }),
    REPORT,
    false,
  );
  assert.equal(engine.ok, false);
  if (!engine.ok) assert.match(engine.reason, /workflow engine drives this session/);
  assert.deepEqual(artifactPublishState(session(), REPORT, true), {
    ok: false,
    label: "Claude artifact",
    reason: "Save this file first, so the published page is the file on disk",
  });
  assert.deepEqual(artifactPublishState(session(), null, false), {
    ok: false,
    label: "Claude artifact",
    reason: "Open a file to publish it as a Claude artifact",
  });
});
