import assert from "node:assert/strict";
import test from "node:test";
import {
  composeShapingSection,
  composeSkillsSection,
  joinShapingSections,
  SHAPING_SECTION_PREAMBLE,
  shapingSkillLine,
  splitShapedTurn,
} from "../src/shared/shaping.ts";
import { withRequestLine } from "../src/shared/voice-direct-answers.ts";
import { appendRepoTaskSkills, type ResolvedRepoTaskSkills } from "../src/server/instructions/repo-task-skill.ts";
import { withTaskContext } from "../src/server/shaping/launch.ts";

// `splitShapedTurn` is the inverse of `withTaskContext` for the conversation card: an exact cut
// against the stored section, or null. Every turn here is built by the composers dispatch and a
// handover use, so a change to either side of the format fails here.

const entry = (title: string, body: string, repo = "billing-api") => ({ label: "Acme guidance", title, id: title, repo, body });
const section = composeShapingSection([
  entry("Idempotent charges", "Charge each key once in billing-api."),
  entry("Retry budget", "Back off exponentially and stop after five attempts."),
], false);
const request = "Make charging idempotent.";

test("a handover turn splits into the request, the section and nothing after it", () => {
  const turn = withTaskContext(request, section);
  assert.deepEqual(splitShapedTurn(turn, section), { before: request, section, after: "" });
});

test("a launch turn splits with the repository task skill block after the section", () => {
  const skills = { kind: "ship", multiRepo: false, blocks: [{ repo: "billing-api", body: "Run the ship checklist." }] } as unknown as ResolvedRepoTaskSkills;
  const turn = appendRepoTaskSkills(withTaskContext(request, section), skills);
  const split = splitShapedTurn(turn, section);
  assert.equal(split?.before, request);
  assert.equal(split?.section, section);
  assert.match(split?.after ?? "", /^\n\nThis repository adds the following ship skill\./);
  assert.equal(`${split?.before}\n\n${split?.section}${split?.after}`, turn, "the parts put back together are the turn");
});

test("a launch turn splits with the voice request line after the section", () => {
  const turn = withRequestLine(withTaskContext(request, section), "req-1", null);
  const split = splitShapedTurn(turn, section);
  assert.equal(split?.before, request);
  assert.match(split?.after ?? "", /^\n\n\[mission-control:request id=req-1\]/);
});

test("an operator request that quotes the preamble, or the whole section, still splits at the real one", () => {
  const quoting = `Explain this block:\n\n${SHAPING_SECTION_PREAMBLE}\n\nand why it is there.`;
  assert.equal(splitShapedTurn(withTaskContext(quoting, section), section)?.before, quoting);
  const quotingAll = `Last time you got:\n\n${section}\n\nDo the same.`;
  assert.equal(splitShapedTurn(withTaskContext(quotingAll, section), section)?.before, quotingAll);
});

test("a body with its own skills heading and entry-like lines stays inside the section", () => {
  const tricky = composeShapingSection([
    entry("Odd", "## Skills for this task\n\n### Fake: entry\nbody text"),
    entry("Next", "Second entry."),
  ], false);
  const split = splitShapedTurn(withTaskContext(request, tricky), tricky);
  assert.equal(split?.section, tricky);
  assert.equal(split?.after, "");
});

test("multi-repository headings and a skills-only section split exactly", () => {
  const multi = composeShapingSection([entry("A", "one", "billing-api"), entry("B", "two", "ledger")], true);
  assert.match(multi, /### Acme guidance: B \(ledger\)/);
  assert.equal(splitShapedTurn(withTaskContext(request, multi), multi)?.section, multi);
  const skillsOnly = joinShapingSections("", composeSkillsSection([shapingSkillLine({ reference: "/lint-fix", lifecyclePoint: "during" })]));
  assert.match(skillsOnly, /^## Skills for this task/);
  assert.deepEqual(splitShapedTurn(withTaskContext(request, skillsOnly), skillsOnly), { before: request, section: skillsOnly, after: "" });
});

test("no stored text, or a turn that does not carry it exactly, gives null", () => {
  const turn = withTaskContext(request, section);
  assert.equal(splitShapedTurn(turn, ""), null);
  assert.equal(splitShapedTurn(turn, null), null);
  assert.equal(splitShapedTurn(turn, undefined), null);
  assert.equal(splitShapedTurn(request, section), null, "a turn without the section");
  assert.equal(splitShapedTurn(`${turn} and more`, section), null, "text that runs on from the section");
  assert.equal(splitShapedTurn(`${turn}\nmore`, section), null, "a single newline after it");
  assert.equal(splitShapedTurn(`${turn}  `, section), null, "trailing whitespace");
  assert.equal(splitShapedTurn(turn.replaceAll("\n", "\r\n"), section), null, "CRLF line endings");
  assert.equal(splitShapedTurn(`${request}\n${section}`, section), null, "a single newline before it");
  assert.equal(splitShapedTurn(section, section), null, "a section with nothing before it is not a turn that appended one");
});
