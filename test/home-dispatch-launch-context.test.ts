// "Added by Mission Control" (headless mode): the pure anatomy behind the home session's launch
// card. Turn one is composed here with the real composers, so a change to how a launch is put
// together breaks these tests instead of silently breaking the card.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = realpathSync(tempDir("mission-launch-context-"));

const { composeLaunchContext, REQUEST_PLACEHOLDER } = await import("../src/server/home-dispatch/launch-context.ts");
const { appendRepoTaskSkills } = await import("../src/server/instructions/repo-task-skill.ts");
const { withTaskContext } = await import("../src/server/shaping/launch.ts");
const { composeShapingSection, TaskShapingSchema } = await import("../src/shared/shaping.ts");
const { withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
const { HomeDispatchLaunchContextSchema } = await import("../src/shared/home-dispatch.ts");

type Input = Parameters<typeof composeLaunchContext>[0];

const REQUEST = "The retry test in test/retry.test.ts fails about one run in ten on CI.\nFind the race and fix it.";
const MANIFEST = "## Repository manifest\n- mission-control: /w/mc-7 (primary)\n\n---\n";
const CONTRACT = "## Task kind contract: Fix a bug\nReproduce first. Write the failing test before the fix.";
const SKILL_BODY = "# Bug fix\n\nReproduce before you touch the code.\n\n- Name the smallest command that shows the bug.";
const ENTRIES = [{ label: "guidance", title: "Retry policy ADR", id: "adr-7", repo: "/w/mc-7", body: "Retries back off exponentially.\n" }];
const SECTION = composeShapingSection(ENTRIES, false);

const skills = (over: Partial<NonNullable<Input["skills"]>> = {}): NonNullable<Input["skills"]> => ({
  included: [{ repo: "/w/mc-7", kind: "bugfix", path: ".claude/skills/bugfix/SKILL.md", bytes: 96, truncated: false }],
  skipped: [],
  ...over,
});

const shaping = (over: Record<string, unknown> = {}) =>
  TaskShapingSchema.parse({
    state: "ok", at: 1, durationMs: 4, entries: 1, bytes: 180, truncated: false,
    shapers: [{ id: "guidance", label: "guidance", stage: "context", origin: "registered", outcome: "ok", reason: null, durationMs: 4, entries: 1, bytes: 180, truncated: false, sha256: "0".repeat(64), version: null }],
    skills: [{ name: "lint-fix", lifecyclePoint: "before", reasonId: "r1", shaper: "router", repositories: [], state: "announced", verified: true, reason: null }],
    ...over,
  });

/** Turn one as dispatch composes it: manifest, request, contract, task context, then the skill. */
function composedTurn(opts: { skill?: boolean; context?: boolean } = {}): string {
  const contract = `${MANIFEST}${REQUEST}\n\n${CONTRACT}`;
  const shaped = opts.context === false ? contract : withTaskContext(contract, SECTION);
  if (opts.skill === false) return shaped;
  return appendRepoTaskSkills(shaped, {
    kind: "bugfix", multiRepo: false, blocks: [{ repo: "/w/mc-7", body: SKILL_BODY }], contributingWorktreePaths: [], record: skills(),
  });
}

const input = (over: Partial<Input> = {}): Input => ({
  sessionId: "w-1",
  kind: "bugfix",
  hasRepository: true,
  turn: composedTurn(),
  request: REQUEST,
  standing: { text: "Never use an em dash.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/code/mission-control", matchedKey: "/code/mission-control" }] },
  skills: skills(),
  shaping: { enabled: true, summary: shaping(), delivered: SECTION },
  ...over,
});

const section = (context: ReturnType<typeof composeLaunchContext>, id: string) => {
  const found = context.sections.find((s) => s.id === id);
  assert.ok(found, `section ${id}`);
  return found;
};

test("a fully shaped launch is cut into its four sections, each exactly as delivered", () => {
  const context = HomeDispatchLaunchContextSchema.parse(composeLaunchContext(input()));
  assert.deepEqual(context.sections.map((s) => [s.id, s.state]), [["standing", "sent"], ["skill", "sent"], ["context", "sent"], ["contract", "sent"]]);

  const standing = section(context, "standing");
  assert.equal(standing.text, "Never use an em dash.");
  assert.equal(standing.detail, "system prompt · rule for mission-control");
  assert.equal(standing.note, "Carried as the system prompt, so it never appears in the conversation.");

  const skill = section(context, "skill");
  // The single-repository heading names the file the row already shows, so the body starts at the skill.
  assert.equal(skill.text, SKILL_BODY);
  assert.equal(skill.detail, ".claude/skills/bugfix/SKILL.md");
  assert.equal(skill.format, "markdown");

  const shaped = section(context, "context");
  assert.equal(shaped.text, SECTION);
  assert.equal(shaped.token, "1 context entry");
  assert.equal(shaped.detail, "1 entry, 1 skill (lint-fix) · guidance", "who answered and what came back, without the size");

  // What is left is Mission Control's own text, with the request marked where it sat.
  const contract = section(context, "contract");
  assert.equal(contract.text, `${MANIFEST}${REQUEST_PLACEHOLDER}\n\n${CONTRACT}`);
  assert.doesNotMatch(contract.text!, /Bug fix|Task context|adds the following/);
  assert.equal(context.bytes, context.sections.reduce((sum, s) => sum + (s.bytes ?? 0), 0));
});

test("the cut holds for turn one as Claude's parser stores it: trimmed, with long newline runs cut to two", () => {
  const stored = composedTurn().replace(/\n{3,}/g, "\n\n").trim();
  const context = composeLaunchContext(input({ turn: stored }));
  assert.equal(section(context, "skill").text, SKILL_BODY);
  // The card shows the section as it was stored, which the dashboard's card does too.
  assert.equal(section(context, "context").text, SECTION);
  assert.equal(section(context, "contract").text, `${MANIFEST}${REQUEST_PLACEHOLDER}\n\n${CONTRACT}`.replace(/\n{3,}/g, "\n\n"));
});

test("a request that also occurs in the contract's heading is replaced where it stood, not in the contract", () => {
  const request = "Fix a bug";
  const turn = `${MANIFEST}${request}\n\n${CONTRACT}`;
  const context = composeLaunchContext(input({ turn, request, skills: null, shaping: { enabled: false, summary: null, delivered: null } }));
  assert.equal(section(context, "contract").text, `${MANIFEST}${REQUEST_PLACEHOLDER}\n\n${CONTRACT}`);
});

test("a request of words that also occur later in Mission Control's text is cut at its first occurrence", () => {
  const request = "the work";
  const tail = "\nWhen done, report that " + request + " is complete.";
  const turn = MANIFEST + "Please finish " + request + " today\n\n" + CONTRACT + tail;
  const context = composeLaunchContext(input({ turn, request, skills: null, shaping: { enabled: false, summary: null, delivered: null } }));
  assert.equal(section(context, "contract").text, MANIFEST + "Please finish " + REQUEST_PLACEHOLDER + " today\n\n" + CONTRACT + tail);
});

test("a shaped launch still shows its delivered context after Task shaping is turned off", async () => {
  const { shapingOf } = await import("../src/server/home-dispatch/launch-context.ts");
  const task = { id: "t-shaped", sessionId: "w-1", shaping: shaping({ sessionId: "w-1", deliveryId: "d-1" }), shapingDelivery: "d-1" } as never;
  const flags = await import("../src/server/feature-flags/index.ts");
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: false }).ok, true);
  const off = shapingOf(task);
  assert.equal(off.enabled, true, "a recorded delivery is reported even with the flag off");
  assert.equal(off.summary?.entries, 1);
});

test("a spoken request's line at the very end is neither the skill nor the contract", () => {
  const spoken = withRequestLine(composedTurn(), "req-1", null);
  const context = composeLaunchContext(input({ turn: spoken }));
  assert.equal(section(context, "skill").text, SKILL_BODY);
  assert.doesNotMatch(section(context, "contract").text!, /\[mission-control:/);
});

test("a launch with nothing extra says so on every row, and names where a task skill would come from", () => {
  const context = composeLaunchContext(input({
    turn: composedTurn({ skill: false, context: false }),
    standing: null,
    skills: null,
    shaping: { enabled: false, summary: null, delivered: null },
  }));
  assert.deepEqual(context.sections.map((s) => [s.id, s.state, s.detail]), [
    ["standing", "absent", "none · no rule applies to this task"],
    ["skill", "absent", "none · add .claude/skills/bugfix/SKILL.md"],
    ["context", "absent", "none · task shaping is off"],
    ["contract", "sent", "manifest · bugfix contract"],
  ]);
  assert.ok(context.sections.slice(0, 3).every((s) => s.text === null && s.bytes === null));
  assert.equal(context.bytes, section(context, "contract").bytes);
});

test("shaping on with no shaper that applied is absent, not off", () => {
  const context = composeLaunchContext(input({ shaping: { enabled: true, summary: null, delivered: null } }));
  assert.equal(section(context, "context").detail, "none · no shaper applied");
});

test("a task skill that was skipped is amber with the reason, and a newer reason reads as written", () => {
  const tooLarge = composeLaunchContext(input({
    turn: composedTurn({ skill: false }),
    skills: skills({ included: [], skipped: [{ repo: "/w/mc-7", kind: "bugfix", path: ".claude/skills/bugfix/SKILL.md", reason: "too-large" }] }),
  }));
  const skill = section(tooLarge, "skill");
  assert.equal(skill.state, "skipped");
  assert.equal(skill.token, "skill skipped");
  assert.equal(skill.detail, "skipped · the file is too large");
  assert.equal(skill.note, ".claude/skills/bugfix/SKILL.md");

  const future = composeLaunchContext(input({ skills: skills({ included: [], skipped: [{ repo: "/r", kind: "bugfix", path: "p", reason: "quarantined" }, { repo: "/s", kind: "bugfix", path: "q", reason: "empty" }] }) }));
  assert.equal(section(future, "skill").detail, "skipped · quarantined (+1 more)");
});

test("degraded shaping is its own state, with the shaper's reason", () => {
  const failed = { id: "guidance", label: "guidance", stage: "context", origin: "registered", outcome: "timed_out", reason: null, durationMs: 10_000, entries: 0, bytes: 0, truncated: false, sha256: "0".repeat(64), version: null };
  // A launch that added nothing: the reason alone.
  const summary = shaping({ state: "degraded", entries: 0, bytes: 0, skills: [], shapers: [failed] });
  const context = composeLaunchContext(input({ shaping: { enabled: true, summary, delivered: SECTION } }));
  const shaped = section(context, "context");
  assert.equal(shaped.state, "degraded");
  assert.equal(shaped.detail, "degraded · guidance: Timed out");
  assert.equal(shaped.token, "context degraded");

  // One shaper failed and another still answered: the reason, then who added what, without the size.
  const partial = shaping({
    state: "degraded", entries: 2, bytes: 90, skills: [],
    shapers: [failed, { ...failed, id: "notes", label: "Shared context", outcome: "ok", entries: 2, bytes: 90, version: "v0.3.0" }],
  });
  const mixed = section(composeLaunchContext(input({ shaping: { enabled: true, summary: partial, delivered: SECTION } })), "context");
  assert.equal(mixed.detail, "degraded · guidance: Timed out · Shared context v0.3.0 added 2 entries");
  assert.equal(mixed.token, "context degraded", "the token stays short");
});

test("a part that cannot be cut stays under Mission Control, and its section says why", () => {
  // The record says a skill was included, but this turn does not carry its lead line.
  const context = composeLaunchContext(input({ turn: composedTurn({ skill: false }) }));
  const skill = section(context, "skill");
  assert.equal(skill.state, "sent");
  assert.equal(skill.text, null);
  assert.equal(skill.note, "Could not be separated from turn one; it is under Mission Control.");
});

test("an unreadable turn one leaves the cut sections empty and says so", () => {
  const context = composeLaunchContext(input({ turn: null }));
  assert.equal(section(context, "skill").note, "Turn one could not be read.");
  assert.equal(section(context, "contract").text, null);
  assert.equal(section(context, "contract").note, "Turn one could not be read.");
  // Standing instructions come from the launch snapshot, not the transcript, so they still show.
  assert.equal(section(context, "standing").text, "Never use an em dash.");
});

test("standing instructions carried in turn one are not repeated under Mission Control", () => {
  const rule = "Run npm run lint before you push.";
  const turn = composedTurn().replace(REQUEST, `${rule}\n\n${REQUEST}`);
  const context = composeLaunchContext(input({ turn, standing: { text: rule, mechanism: "prompt-prefix", sources: [{ repoPath: "/r/app", matchedKey: null }] } }));
  const standing = section(context, "standing");
  assert.equal(standing.detail, "turn one · machine-wide default");
  assert.equal(standing.note, null);
  assert.doesNotMatch(section(context, "contract").text!, /npm run lint/);
});

test("a task with no repository says so instead of suggesting a skill file", () => {
  const context = composeLaunchContext(input({ hasRepository: false, skills: null, turn: composedTurn({ skill: false }) }));
  assert.equal(section(context, "skill").detail, "none · the task has no repository");
  assert.equal(section(context, "contract").detail, "bugfix contract");
});
