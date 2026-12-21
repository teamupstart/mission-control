import { test } from "node:test";
import assert from "node:assert/strict";
import { skillCommand } from "../src/shared/harness-capabilities.ts";
import type { SkillsConfig } from "../src/shared/skills-config.ts";
import type { AgentType } from "../src/shared/types.ts";
import {
  requiredSkillCommand,
  skillInvocationForAgent,
  type RequiredSkillCommandDeps,
} from "../src/server/skills/invoke.ts";
import { noteKeyFor } from "../src/server/registry.ts";
import { mkSession } from "./helpers/session-fixture.ts";

const config: SkillsConfig = {
  enabled: true,
  alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository" as const, grillFirstKinds: [], defaultSkillEnabled: false, globalInstall: false,
  skills: { "pull-request": true },
  generation: 3,
  generationAt: 100,
};

function deps(over: Partial<RequiredSkillCommandDeps> = {}): RequiredSkillCommandDeps {
  return {
    config: () => config,
    catalog: () => ({
      readable: true,
      skills: [{
        id: "pull-request",
        name: "pull-request",
        description: "Prepare a PR",
        category: "shipping",
        enforcement: "triggered",
      }],
      present: new Set(["pull-request"]),
      problems: [],
    }),
    acks: () => new Map(),
    installProblem: () => null,
    command: skillCommand,
    ...over,
  };
}

test("a required workflow skill uses each harness's native invocation", () => {
  const expected: Partial<Record<AgentType, string>> = {
    claude: "/pull-request",
    codex: "$pull-request - run this skill now.",
    pi: "/skill:pull-request",
    gemini: "Activate the pull-request skill and follow it now.",
  };
  for (const agent of Object.keys(expected) as Array<keyof typeof expected>) {
    const result = requiredSkillCommand(
      mkSession({ agent, startedAt: config.generationAt }),
      "pull-request",
      deps(),
    );
    assert.deepEqual(result, { ok: true, command: expected[agent] }, agent);
  }
});

test("a required skill can be invoked from the catalog default without a row override", () => {
  const defaultOn = { ...config, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository" as const, grillFirstKinds: [], defaultSkillEnabled: true, globalInstall: false, skills: {} };
  const fromDefault = deps({ config: () => defaultOn });

  assert.deepEqual(
    skillInvocationForAgent("claude", "pull-request", fromDefault),
    { ok: true, command: "/pull-request" },
  );
  assert.deepEqual(
    requiredSkillCommand(
      mkSession({ agent: "claude", startedAt: defaultOn.generationAt }),
      "pull-request",
      fromDefault,
    ),
    { ok: true, command: "/pull-request" },
  );
});

test("a required workflow skill fails closed when disabled, drifted, or not loaded", () => {
  const session = mkSession({ agent: "claude", startedAt: 1 });

  const disabled = requiredSkillCommand(session, "pull-request", deps({
    config: () => ({ ...config, enabled: false }),
  }));
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.match(disabled.message, /Enable Skills/);

  const drifted = requiredSkillCommand(session, "pull-request", deps({
    installProblem: () => "pull-request is switched on but isn't installed",
  }));
  assert.equal(drifted.ok, false);
  if (!drifted.ok) assert.match(drifted.message, /isn't installed/);

  const stale = requiredSkillCommand(session, "pull-request", deps());
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.match(stale.message, /reload its skills/);

  const current = requiredSkillCommand(session, "pull-request", deps({
    acks: () => new Map([[noteKeyFor(session), config.generation]]),
  }));
  assert.deepEqual(current, { ok: true, command: "/pull-request" });
});

/**
 * The launch-time half of the same gate, and the one rung it must NOT borrow.
 *
 * A caller deciding whether an agent it is about to LAUNCH could follow a skill has no session
 * to measure a reload watermark against, and the one it would start has not read anything yet -
 * so the watermark is not a conservative extra check there, it is a wrong answer. Everything
 * else is the same ladder, asked of the agent instead of the session, so the two cannot drift
 * into two different opinions about whether a skill is on.
 */
test("the agent-level check is the same ladder without the per-conversation watermark", () => {
  // The session behind the watermark that `requiredSkillCommand` correctly refuses above.
  const stale = requiredSkillCommand(mkSession({ agent: "claude", startedAt: 1 }), "pull-request", deps());
  assert.equal(stale.ok, false);

  // The same config, asked about the harness rather than that conversation.
  assert.deepEqual(
    skillInvocationForAgent("claude", "pull-request", deps()),
    { ok: true, command: "/pull-request" },
  );

  // Every other rung still refuses, so this is a narrower question and not a weaker one.
  const disabled = skillInvocationForAgent("claude", "pull-request", deps({
    config: () => ({ ...config, enabled: false }),
  }));
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.match(disabled.message, /Enable Skills/);

  const untoggled = skillInvocationForAgent("claude", "retro", deps());
  assert.equal(untoggled.ok, false, "a skill that is not switched on is refused by id");

  const drifted = skillInvocationForAgent("claude", "pull-request", deps({
    installProblem: () => "pull-request is switched on but isn't installed",
  }));
  assert.equal(drifted.ok, false);
  if (!drifted.ok) assert.match(drifted.message, /isn't installed/);

  const missing = skillInvocationForAgent("claude", "pull-request", deps({
    catalog: () => ({ readable: true, skills: [], present: new Set<string>(), problems: [] }),
  }));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.message, /unavailable in this build/);

  // Per AGENT, so a drifted link under one harness's directory says nothing about another's.
  const perAgent = skillInvocationForAgent("codex", "pull-request", deps({
    installProblem: (agent) => (agent === "claude" ? "claude's link drifted" : null),
  }));
  assert.deepEqual(perAgent, { ok: true, command: "$pull-request - run this skill now." });
});

test("issue #2361: embedded Claude SDK proceeds without reload wait while launch-only SDK sessions require restart", () => {
  // Reproduces the post-restart global-cleanup / mid-session toggle state: the session started
  // before `generationAt` and has `ack: 0 < generation`, while its bundle or global link holds
  // the skill (`installProblem` is null).
  const claudeSdk = mkSession({ agent: "claude", runtime: "sdk", terminals: [], startedAt: 1 });
  assert.deepEqual(requiredSkillCommand(claudeSdk, "pull-request", deps()), {
    ok: true,
    command: "/pull-request",
  });

  // Launch-only runtimes (Pi SDK, Gemini SDK) do not reload live, so a session predating a
  // skills generation bump refuses with an actionable restart-required message instead of
  // waiting forever for a reload command or sending an unloaded skill.
  const stalePiSdk = mkSession({ agent: "pi", runtime: "sdk", terminals: [], startedAt: 1 });
  const piSdkRefused = requiredSkillCommand(stalePiSdk, "pull-request", deps());
  assert.equal(piSdkRefused.ok, false);
  if (!piSdkRefused.ok) {
    assert.equal(piSdkRefused.reason, "worker-predates");
    assert.equal(
      piSdkRefused.message,
      "Restart this Pi session to load its updated skills before sending this instruction.",
    );
  }
  const freshPiSdk = mkSession({ agent: "pi", runtime: "sdk", terminals: [], startedAt: config.generationAt });
  assert.deepEqual(requiredSkillCommand(freshPiSdk, "pull-request", deps()), {
    ok: true,
    command: "/skill:pull-request",
  });

  const staleGeminiSdk = mkSession({ agent: "gemini", runtime: "sdk", terminals: [], startedAt: 1 });
  const geminiSdkRefused = requiredSkillCommand(staleGeminiSdk, "pull-request", deps());
  assert.equal(geminiSdkRefused.ok, false);
  if (!geminiSdkRefused.ok) {
    assert.equal(geminiSdkRefused.reason, "worker-predates");
    assert.equal(
      geminiSdkRefused.message,
      "Restart this Gemini (Antigravity) session to load its updated skills before sending this instruction.",
    );
  }

  // Terminal sessions of reload-capable harnesses still enforce the reload watermark.
  const claudeTerminal = mkSession({ agent: "claude", runtime: "terminal", startedAt: 1 });
  const terminalRefused = requiredSkillCommand(claudeTerminal, "pull-request", deps());
  assert.equal(terminalRefused.ok, false);
  if (!terminalRefused.ok) {
    assert.equal(terminalRefused.reason, "worker-predates");
    assert.match(terminalRefused.message, /Wait for Claude Code to reload its skills/);
  }
  const piTerminal = mkSession({ agent: "pi", runtime: "terminal", startedAt: 1 });
  const piTerminalRefused = requiredSkillCommand(piTerminal, "pull-request", deps());
  assert.equal(piTerminalRefused.ok, false);
  if (!piTerminalRefused.ok) {
    assert.equal(piTerminalRefused.reason, "worker-predates");
    assert.match(piTerminalRefused.message, /Wait for Pi to reload its skills/);
  }

  // SDK sessions still fail closed when the skill is disabled or missing on disk.
  const sdkDisabled = requiredSkillCommand(claudeSdk, "pull-request", deps({
    config: () => ({ ...config, enabled: false }),
  }));
  assert.equal(sdkDisabled.ok, false);
  if (!sdkDisabled.ok) assert.equal(sdkDisabled.reason, "skills-off");

  const sdkMissing = requiredSkillCommand(claudeSdk, "pull-request", deps({
    sessionInstallProblem: () => "pull-request is switched on but this session has it neither in its own skill folder nor from a global link - start a new session to load it",
  }));
  assert.equal(sdkMissing.ok, false);
  if (!sdkMissing.ok) assert.match(sdkMissing.message, /neither in its own skill folder/);
});
