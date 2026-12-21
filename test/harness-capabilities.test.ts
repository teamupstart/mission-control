import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentType, Session } from "../src/shared/types.ts";
// Type-only, so it is erased rather than resolved: a static import of `actions.ts` here
// would reach the db before the HARNESS_HOME preamble below has run.
import type { InjectDeps } from "../src/server/actions.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";

// What is at stake: a harness that declares a capability `null` must land on the SAME
// path the daemon already takes when that capability is unavailable for any other reason
// - the pane it cannot read, the session with no hooks, the file that isn't there. Not a
// new branch, and above all not a silent no-op.
//
// The distinction is what the whole guard migration is for. `if (agent !== "claude")`
// states WHO, so the next harness inherits a decision nobody made about it: a permission
// mode walked with keystrokes the agent doesn't understand, a `/reload-skills` typed as a
// prompt, a queue that never ticks, and - the live defect this item fixes - Claude's
// `/clear` submitted into a Codex composer, ungated, on every reset.
//
// So each block below pins one capability at BOTH ends: the null harness is refused, and
// its refusal is indistinguishable from the pre-existing degradation the code was already
// tested for.

const home = tempDir("harness-caps-");
// Set before importing anything that resolves the state dir (routes.ts reaches the db).
process.env.HARNESS_HOME = join(home, "state");
process.env.CODEX_HOME = join(home, "codex");

const { AGENT_TYPES } = await import("../src/shared/types.ts");
const { AGENT_IDENTITY } = await import("../src/shared/agent.ts");
const {
  HARNESS_CAPABILITIES,
  autoModeAgents,
  autoModeUnsupportedWhy,
  capabilitiesFor,
  sessionEffortLevels,
  skillLoadsAtLaunchOnly,
  skillReloadCommand,
  skillsAgents,
  supportsSessionEffort,
  workQueueUnsupportedWhy,
  missionToolsUnavailableWhy,
  workQueueBlockedReason,
} = await import("../src/shared/harness-capabilities.ts");
const { HARNESSES, foremanAutomationAuthorized } = await import("../src/server/harness/index.ts");
import type { RouteDeps } from "../src/server/routes.ts";
import { tempDir } from "./temp-root.mjs";
const { buildApp } = await import("../src/server/routes.ts");
const { ModePicker } = await import("../src/web/components/ModePicker.tsx");
const { EffortPicker, reconcileOptimisticEffort } = await import("../src/web/components/EffortPicker.tsx");
const { pickableModes } = await import("../src/web/lib/format.ts");
const { reloadOwed, pendingReloads } = await import("../src/server/skills/reload.ts");
const { tickTargets } = await import("../src/server/foreman/queue-machine.ts");
const { decidePromptedWrapup } = await import("../src/server/foreman/prompted-wrapup.ts");
const { permissionRowMatches, resetToOrigin } = await import("../src/server/actions.ts");
const { bindSession } = await import("../src/server/terminal/registry.ts");
const { stubRun } = await import("../src/server/util/exec.ts");
const { meta, mkSession } = await import("./helpers/session-fixture.ts");
const { mkOriginAndClone } = await import("./helpers/git-fixture.ts");
const { MODEL_PICKER_XHIGH } = await import("./fixtures/claude-panes.ts");

after(() => rmSync(home, { recursive: true, force: true }));

type SplitCap = "extensions" | "permissionModes" | "skills" | "workQueue" | "clearContext" | "mcp" | "interrupt" | "missionTools";

/** An agent whose harness declares the capability, and one that declares it null. */
function split<K extends SplitCap>(cap: K) {
  const has = AGENT_TYPES.filter((a) => capabilitiesFor(a)[cap] !== null);
  const hasnt = AGENT_TYPES.filter((a) => capabilitiesFor(a)[cap] === null);
  return { has, hasnt };
}

/**
 * Run `fn` with one agent's capability forced to null, then put it back.
 *
 * The "deliberate fixture" the null-coverage test below asks for. Codex used to declare
 * `skills`, `clearContext` and `mcp` null and so exercised those degradation paths for
 * free; it declares all three now, and a `hasnt` list that has quietly gone empty makes
 * every loop over it pass by iterating nothing. The paths are still live - they are what
 * a third harness that fills in less than these two would land on - so they get a fixture
 * rather than being dropped.
 *
 * Both records, because `HARNESSES` SPREADS `HARNESS_CAPABILITIES` at module load: a
 * server-side reader (`harnessFor`) would otherwise still see the real value.
 */
async function withCapabilityNull<T>(agent: AgentType, cap: SplitCap, fn: () => Promise<T> | T): Promise<T> {
  const caps = HARNESS_CAPABILITIES[agent];
  const harness = HARNESSES[agent] as unknown as Record<string, unknown>;
  const priorCap = caps[cap];
  const priorHarness = harness[cap];
  (caps as unknown as Record<string, unknown>)[cap] = null;
  harness[cap] = null;
  try {
    return await fn();
  } finally {
    (caps as unknown as Record<string, unknown>)[cap] = priorCap;
    harness[cap] = priorHarness;
  }
}

// ---- the record itself ----

test("every agent answers every capability, and each entry knows its own id", () => {
  for (const agent of AGENT_TYPES) {
    const caps = capabilitiesFor(agent);
    assert.equal(caps.id, agent, "a capability entry's id must match its key");
  }
  assert.deepEqual(Object.keys(HARNESS_CAPABILITIES).sort(), [...AGENT_TYPES].sort());
});

test("the server harness registry IS the shared record, plus what needs a filesystem", () => {
  // The split is by PURITY, not by capability. If these ever stop being the same values,
  // the dashboard and the daemon are answering the same question two ways - which is the
  // duplicate-register defect this layer exists to avoid, one layer down.
  for (const agent of AGENT_TYPES) {
    const caps = capabilitiesFor(agent);
    const harness = HARNESSES[agent];
    assert.equal(harness.permissionModes, caps.permissionModes);
    assert.equal(harness.skills, caps.skills);
    assert.equal(harness.workQueue, caps.workQueue);
    assert.equal(harness.clearContext, caps.clearContext);
    assert.equal(harness.mcp, caps.mcp);
    assert.equal(harness.effort, caps.effort);
    assert.equal(harness.interrupt, caps.interrupt);
  }
});

test("each shipped harness declares its launch-time effort syntax", () => {
  assert.deepEqual(capabilitiesFor("claude").effort?.launchArgs("high"), ["--effort", "high"]);
  assert.deepEqual(capabilitiesFor("codex").effort?.launchArgs("xhigh"), [
    "-c",
    "model_reasoning_effort=xhigh",
  ]);
});

test("driver-owned effort offers the model's choices even when the current level is unknown", () => {
  assert.deepEqual(sessionEffortLevels("gemini", "gemini-4-neon", null), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(sessionEffortLevels("gemini", "gemini-4-carbon-medium", null), ["low", "medium", "high"]);
  assert.deepEqual(sessionEffortLevels("codex", "gpt-5.6-sol", null), []);
});

test("the live effort picker follows the selected model, not the launch default", () => {
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-6-astra").includes("max"), true);
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-6-sol").includes("max"), true);
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-6.2-sol").includes("max"), true);
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-6-luna").includes("max"), true);
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-5.6-sol").includes("max"), true);
  assert.equal(capabilitiesFor("codex").effort?.levelsFor("gpt-5.6-luna").includes("max"), false);
  assert.deepEqual(sessionEffortLevels("codex", "gpt-5.6-sol", "high"), ["medium", "high", "xhigh"]);
  assert.deepEqual(sessionEffortLevels("codex", "gpt-5.6-sol", "xhigh"), ["high", "xhigh"]);
  assert.deepEqual(sessionEffortLevels("codex", "gpt-5.6-sol", "max"), ["xhigh", "max"]);
  assert.equal(supportsSessionEffort("codex", "gpt-5.6-sol", "xhigh", "max"), false);
  assert.equal(supportsSessionEffort("codex", "gpt-5.6-sol", "max", "xhigh"), true);
  assert.equal(supportsSessionEffort("codex", "gpt-5.5", "xhigh", "max"), false);
  assert.equal(supportsSessionEffort("claude", "claude-opus-4-8", "high", "max"), true);
  const claude = capabilitiesFor("claude").effort?.sessionPicker;
  const codex = capabilitiesFor("codex").effort?.sessionPicker;
  assert.equal(claude?.kind, "horizontal");
  assert.equal(codex?.kind, "shortcuts");
  assert.equal(claude?.kind === "horizontal" ? claude.command : null, "/model");
  assert.equal(
    claude?.selected(MODEL_PICKER_XHIGH, "Opus 4.8"),
    "xhigh",
  );
});

test("every capability's null path is exercised, by a real harness or a named fixture", () => {
  // Pi still declares MCP null, but now declares the lifecycle capability: its missing
  // Mission integration is a per-session refusal. WorkQueue joins the named null fixtures.
  //
  // The point of naming them HERE is that the two lists cannot drift apart silently. A
  // capability that gains a null declarer must leave `BY_FIXTURE`, and one that loses its
  // last declarer must join it - either way this fails first, rather than a loop over an
  // empty `hasnt` quietly asserting nothing.
  //
  // `interrupt` is the move this assertion was written to catch, and it happened exactly as
  // predicted. It arrived with pi as its real null declarer - pi has no embedded driver, so
  // there was no interrupt primitive to reach and the pane mechanism did not exist. Adding
  // `escape` to the terminal vocabulary gave pi the only mechanism it can ever have, the
  // slot lost its last null declarer, and this test went red until `interrupt` moved here.
  // Gemini's embedded driver gave it a Work Queue, which left `workQueue` with no real null
  // declarer, so it moved here exactly as `interrupt` did. Phase 3 then gave Gemini a skills
  // directory and Mission tools, the last real `skills: null` and `missionTools: null`, so
  // both moved here too: the codex fixtures below are their null paths now.
  const BY_FIXTURE: readonly SplitCap[] = ["interrupt"];
  for (const cap of [
    "extensions",
    "permissionModes",
    "skills",
    "workQueue",
    "clearContext",
    "mcp",
    "missionTools",
    "interrupt",
  ] as const) {
    const declared = split(cap).hasnt.length > 0;
    if (BY_FIXTURE.includes(cap)) {
      assert.equal(declared, false, `${cap} has a real null declarer again - drop it from BY_FIXTURE`);
    } else {
      assert.ok(declared, `nothing declares ${cap} null - give it a withCapabilityNull fixture`);
    }
  }
});

// ---- permission modes ----

const registry = { getSession: (id: string) => SESSIONS.get(id) } as unknown as RouteDeps["registry"];
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
const HEADERS = { host: "127.0.0.1:7317" };
const SESSIONS = new Map<string, Session>();

test("auto mode can be armed by launch arguments or an SDK driver", () => {
  const codex = capabilitiesFor("codex");
  assert.equal(codex.permissionModes?.launchArgs, null);
  assert.equal(codex.runtimes.includes("sdk"), true);
  assert.equal(autoModeAgents().includes("codex"), true);
  assert.equal(autoModeUnsupportedWhy("codex"), null);

  const claude = HARNESS_CAPABILITIES.claude;
  const modes = claude.permissionModes!;
  const launchArgs = modes.launchArgs;
  const runtimes = claude.runtimes;
  modes.launchArgs = null;
  claude.runtimes = ["terminal"];
  try {
    assert.equal(autoModeAgents().includes("claude"), false);
    assert.equal(
      autoModeUnsupportedWhy("claude"),
      "Claude Code has an autonomous permission mode but no launch-argument renderer, so Mission Control cannot arm it at launch; its live TUI walk is reserved for a human changing an existing session.",
    );
  } finally {
    modes.launchArgs = launchArgs;
    claude.runtimes = runtimes;
  }
});

test("both mode routes refuse a harness with no permission modes, and name it", async () => {
  const { hasnt } = split("permissionModes");
  for (const agent of hasnt) {
    const s = mkSession({ id: `mode-${agent}`, agent });
    SESSIONS.set(s.id, s);
    for (const path of [`/api/sessions/${s.id}/mode/cycle`, `/api/sessions/${s.id}/mode`]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { ...HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ mode: "plan" }),
      });
      // A 400 BEFORE the walk, not a walk that times out having typed Shift+Tab into
      // somebody's editor. The sentence names the harness, so a fourth one does not
      // inherit "permission modes are a Claude feature".
      assert.equal(res.status, 400, path);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, `${AGENT_IDENTITY[agent].label} has no permission modes`, path);
    }
  }
});

test("a harness with no permission modes offers none to pick, so the picker draws nothing", () => {
  const { has, hasnt } = split("permissionModes");
  for (const agent of hasnt) {
    assert.deepEqual(pickableModes(agent), []);
    // Deliberately handed a mode it could never report, so what silences the picker is
    // the CAPABILITY and not the absent reading. The three layouts mount this
    // unconditionally now; an empty string here is what makes that safe.
    const html = renderToStaticMarkup(
      createElement(ModePicker, { session: mkSession({ agent, permissionMode: "plan" }) }),
    );
    assert.equal(html, "", `${agent} must render no mode chip`);
  }
  for (const agent of has) {
    assert.ok(pickableModes(agent).length > 0, `${agent} declares modes but offers none`);
    const html = renderToStaticMarkup(
      createElement(ModePicker, { session: mkSession({ agent, permissionMode: "plan" }) }),
    );
    assert.match(html, /mode-plan/, "the other half: a harness that HAS modes still renders them");
  }
});

test("a Codex session gets the shared picker before its first mode observation", () => {
  assert.deepEqual(pickableModes("codex"), [
    "askForApproval",
    "approveForMe",
    "fullAccess",
    "readOnly",
  ]);
  const html = renderToStaticMarkup(
    createElement(ModePicker, {
      session: mkSession({ agent: "codex", permissionMode: null }),
    }),
  );
  assert.match(html, /mode-btn/);
  assert.match(html, />permissions</);
});

test("a launch-only permission-mode harness (terminal Gemini) never renders a broken live picker", async () => {
  const noModeHtml = renderToStaticMarkup(
    createElement(ModePicker, {
      session: mkSession({ agent: "gemini", permissionMode: null }),
    }),
  );
  assert.equal(noModeHtml, "", "terminal Gemini with no observed mode and null liveControl renders no picker");

  const observedHtml = renderToStaticMarkup(
    createElement(ModePicker, {
      session: mkSession({ agent: "gemini", permissionMode: "plan" }),
    }),
  );
  assert.match(observedHtml, /mode-plan/, "observed mode still renders as a read-only badge");
  assert.doesNotMatch(observedHtml, /mode-btn/, "must not render an interactive button when liveControl is null");

  const session = mkSession({ id: "mode-gemini-cycle", agent: "gemini" });
  SESSIONS.set(session.id, session);
  const cycleRes = await app.request(`/api/sessions/${session.id}/mode/cycle`, {
    method: "POST",
    headers: { ...HEADERS, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(cycleRes.status, 400);
});

test("Codex permission rows match their identity without depending on description copy", () => {
  assert.equal(
    permissionRowMatches(
      "Ask for approval (current) Codex can read and edit files in the current workspace.",
      "Ask for approval",
    ),
    true,
  );
  assert.equal(
    permissionRowMatches("Full Access Codex can edit files outside this workspace.", "Full Access"),
    true,
  );
  assert.equal(permissionRowMatches("Full Accessory mode", "Full Access"), false);
});

test("each harness with session-only effort control renders a live picker", () => {
  const sol = renderToStaticMarkup(
    createElement(EffortPicker, {
      session: mkSession({ agent: "codex", meta: meta({ modelId: "gpt-5.6-sol", thinkingLevel: "high" }) }),
    }),
  );
  assert.match(sol, /Change effort for this session/);
  const claude = renderToStaticMarkup(
    createElement(EffortPicker, {
      session: mkSession({ agent: "claude", meta: meta({ thinkingLevel: "high" }) }),
    }),
  );
  assert.match(claude, /Change effort for this session/);

  const unready = renderToStaticMarkup(
    createElement(EffortPicker, {
      session: mkSession({ effortBaselineReady: false, meta: meta({ thinkingLevel: "high" }) }),
    }),
  );
  assert.doesNotMatch(unready, /Change effort for this session/);
  assert.match(unready, /Reasoning effort: high/);
});

test("when a level takes effect is declared by the harness, not inferred from its name", () => {
  // The route branches on this rather than on `agent === "codex"`. Every harness that has
  // an effort spec has to answer, so a fourth one cannot land with the question unasked.
  const declared = Object.fromEntries(
    AGENT_TYPES.map((agent) => {
      const effort = capabilitiesFor(agent).effort;
      return [agent, effort ? effort.driverApplies : "no-effort-spec"];
    }),
  );
  assert.deepEqual(declared, {
    // `applyFlagSettings` moves the running conversation.
    claude: "now",
    // `effort` is a `turn/start` parameter and `turn/steer` has none.
    codex: "next-turn",
    // `AgentSession.setThinkingLevel` writes the agent's state and Pi clamps it to the
    // model, but the request already in flight was built with the old level.
    pi: "next-turn",
    gemini: "now",
    factory: "now",
  });
});

test("a Codex SDK chip says its level is pending rather than claiming the turn changed", () => {
  const session = mkSession({
    agent: "codex",
    runtime: "sdk",
    meta: meta({ modelId: "gpt-5.6-sol", thinkingLevel: "high" }),
    pendingEffort: "xhigh",
  });
  const html = renderToStaticMarkup(createElement(EffortPicker, { session }));
  // Both levels, and which is which: the turn that is running is still on `high`.
  assert.match(html, /Reasoning effort: high on this turn, xhigh from the next turn/);
  assert.match(html, /next turn/);
  assert.match(html, /rt-think-pending/);
  assert.match(html, /rt-think-xhigh/, "the chip leads with the level that was chosen");

  // ...and with nothing pending the chip is exactly what it always was.
  const settled = renderToStaticMarkup(
    createElement(EffortPicker, { session: { ...session, pendingEffort: null } }),
  );
  assert.match(settled, /Reasoning effort: high\. Change effort for this session/);
  assert.doesNotMatch(settled, /rt-think-pending/);
  assert.doesNotMatch(settled, /next turn/);
});

test("a pending effort equal to the running level is not drawn as pending", () => {
  // The registry retires this case itself, so the chip only has to not invent a promise
  // out of a projection that agrees with the card.
  const html = renderToStaticMarkup(
    createElement(EffortPicker, {
      session: mkSession({
        agent: "codex",
        runtime: "sdk",
        meta: meta({ modelId: "gpt-5.6-sol", thinkingLevel: "high" }),
        pendingEffort: "high",
      }),
    }),
  );
  assert.doesNotMatch(html, /rt-think-pending/);
  assert.match(html, /Reasoning effort: high\. Change effort for this session/);
});

test("a read-only chip still says a pending level is pending", () => {
  // No pane, no baseline - the control is gone but the FACT is not, and this is the
  // surface a Board tile falls back to.
  const html = renderToStaticMarkup(
    createElement(EffortPicker, {
      session: mkSession({
        agent: "codex",
        runtime: "sdk",
        effortBaselineReady: false,
        meta: meta({ modelId: "gpt-5.6-sol", thinkingLevel: "high" }),
        pendingEffort: "xhigh",
      }),
    }),
  );
  assert.doesNotMatch(html, /Change effort for this session/);
  assert.match(html, /Reasoning effort: xhigh, applying from the next turn/);
});

test("a newer conflicting metadata read clears an optimistic effort", () => {
  const optimistic = { level: "max" as const, modelId: "claude-opus-4-8", updatedAt: 10 };
  assert.equal(reconcileOptimisticEffort(optimistic, "high", "claude-opus-4-8", 10), optimistic);
  assert.equal(reconcileOptimisticEffort(optimistic, "max", "claude-opus-4-8", 11), null);
  assert.equal(reconcileOptimisticEffort(optimistic, "high", "claude-opus-4-8", 11), null);
  assert.equal(reconcileOptimisticEffort(optimistic, "high", "claude-sonnet-4-6", 10), null);
});

// ---- skills ----

test("a harness with no skills is never owed a reload, however healthy the session", async () => {
  const cfg = { enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository" as const, grillFirstKinds: [], defaultSkillEnabled: false, globalInstall: false, skills: {}, generation: 3, generationAt: 0 };
  await withCapabilityNull("codex", "skills", () => {
    // Everything else about this session is perfect: a pane, hooks seen, idle, started
    // before the generation. The only reason it is excluded is the capability - which is
    // the same `false` a pane-less session gets, and the same one that keeps the panel's
    // counter able to reach zero.
    const s = mkSession({ id: "sk-none", agent: "codex", state: "idle", hooksSeen: true, startedAt: null });
    assert.equal(reloadOwed(s, new Map(), cfg), false);
    assert.equal(pendingReloads([s], new Map(), cfg), 0, "a session nothing can reload must not be counted");
  });
});

test("a harness with skills but NO reload command is owed nothing either", () => {
  const cfg = { enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository" as const, grillFirstKinds: [], defaultSkillEnabled: false, globalInstall: false, skills: {}, generation: 3, generationAt: 0 };
  const owed = AGENT_TYPES.filter((a) => capabilitiesFor(a).skills && !capabilitiesFor(a).skills!.reloadCommand);
  assert.deepEqual(owed, ["codex", "gemini"], "Codex watches its directory; agy acp reads it when a session opens");
  for (const agent of owed) {
    const s = mkSession({ id: `sk-${agent}`, agent, state: "idle", hooksSeen: true, startedAt: null });
    assert.equal(reloadOwed(s, new Map(), cfg), false);
    assert.equal(pendingReloads([s], new Map(), cfg), 0);
    assert.equal(skillsAgents().includes(agent as never), false, "not a broadcast target");
  }
});

test("the reload command comes from the harness, not from a shared constant", () => {
  // It is typed into a live pane, so it has exactly one definition - and that definition
  // is per-harness, which is what stops a second one inheriting Claude's slash vocabulary.
  assert.deepEqual(skillsAgents(), ["claude", "pi"]);
  for (const agent of skillsAgents()) {
    const cmd = capabilitiesFor(agent).skills?.reloadCommand;
    assert.ok(cmd, `${agent} is in skillsAgents() so it must carry a reload command`);
    assert.ok(cmd.startsWith("/"), "a reload command is a slash command");
    assert.doesNotMatch(cmd, /\n/, "a command carrying a newline is two submissions");
  }
  assert.equal(skillReloadCommand("claude", "terminal"), "/reload-skills");
  assert.equal(skillReloadCommand("claude", "sdk"), null);
  assert.equal(skillReloadCommand("pi", "terminal"), "/reload");
  assert.equal(skillReloadCommand("pi", "sdk"), null);
  assert.equal(skillReloadCommand("codex", "terminal"), null);
  assert.equal(skillReloadCommand("codex", "sdk"), null);
  assert.equal(skillReloadCommand("gemini", "sdk"), null);

  assert.equal(skillLoadsAtLaunchOnly("claude", "terminal"), false);
  assert.equal(skillLoadsAtLaunchOnly("claude", "sdk"), false);
  assert.equal(skillLoadsAtLaunchOnly("codex", "terminal"), false);
  assert.equal(skillLoadsAtLaunchOnly("codex", "sdk"), false);
  assert.equal(skillLoadsAtLaunchOnly("pi", "terminal"), false);
  assert.equal(skillLoadsAtLaunchOnly("pi", "sdk"), true);
  assert.equal(skillLoadsAtLaunchOnly("gemini", "sdk"), true);
  assert.equal(skillLoadsAtLaunchOnly("factory", "sdk"), false);
});

// ---- work queue ----

test("a harness that can't hold a queue is never selected for a tick, or asked to wrap up", () => {
  const { has, hasnt } = split("workQueue");
  // `pendingReviews` puts every one of them in `needs-you`, so the ONLY thing that
  // differs between these sessions is the agent - and therefore the only thing that can
  // explain a selection difference is the capability. Without that, a selector that
  // returned nothing at all would satisfy the negative assertion vacuously.
  const sessions = AGENT_TYPES.map((agent) =>
    mkSession({ id: `q-${agent}`, agent, state: "idle", hooksSeen: true, instrumented: true, pendingReviews: 1 }),
  );
  const selected = new Set(tickTargets(sessions, ["drain", "prompted"]).map((s) => s.id));
  for (const agent of hasnt) assert.equal(selected.has(`q-${agent}`), false, `${agent} must not be ticked`);
  for (const agent of has) {
    assert.equal(selected.has(`q-${agent}`), foremanAutomationAuthorized(sessions.find((s) => s.agent === agent)!),
      `${agent} also needs installed lifecycle instrumentation to be ticked`);
  }

  for (const agent of hasnt) {
    const verdict = decidePromptedWrapup({
      session: mkSession({ agent, state: "idle" }),
      bucket: "idle",
      queue: null,
      intent: null,
      cfg: { triggers: ["prompted"] } as never,
      now: 0,
    } as never);
    assert.equal(verdict.kind, "skip");
    assert.match(verdict.why ?? "", new RegExp(AGENT_IDENTITY[agent].label));
  }
});

test("the work-queue null path still refuses selection and explains why", async () => {
  await withCapabilityNull("codex", "workQueue", () => {
    const session = mkSession({
      id: "q-codex-null",
      agent: "codex",
      state: "idle",
      hooksSeen: true,
      instrumented: true,
      pendingReviews: 1,
    });
    assert.deepEqual(tickTargets([session], ["drain", "prompted"]), []);
    assert.match(workQueueUnsupportedWhy("codex") ?? "", /Codex/);

    const verdict = decidePromptedWrapup({
      session,
      bucket: "idle",
      queue: null,
      intent: null,
      cfg: { triggers: ["prompted"] } as never,
      now: 0,
    } as never);
    assert.equal(verdict.kind, "skip");
    assert.match(verdict.why ?? "", /Codex/);
  });
});

test("the panel's refusal and the daemon's are the same sentence, composed once", () => {
  const { has, hasnt } = split("workQueue");
  for (const agent of hasnt) {
    const why = workQueueUnsupportedWhy(agent);
    assert.ok(why, `${agent} needs a reason, not a bare false`);
    // Named from AGENT_IDENTITY rather than hardcoded, so a fourth harness gets a true
    // sentence instead of inheriting Codex's.
    assert.match(why!, new RegExp(AGENT_IDENTITY[agent].label));
  }
  for (const agent of has) assert.equal(workQueueUnsupportedWhy(agent), null);
});

test("Pi Work Queue is managed-only even when terminal hooks exist", () => {
  const session = mkSession({ agent: "pi", runtime: "terminal", hooksSeen: false });
  const queue = capabilitiesFor("pi").workQueue;
  assert.ok(queue);
  assert.equal(HARNESSES.pi.hooks?.scope, "machine");
  assert.equal(foremanAutomationAuthorized(session), false);
  assert.match(workQueueBlockedReason(session)!, /managed Agent SDK/);
  assert.match(queue.uninstrumentedWhy, /has not loaded.*lifecycle hooks/);
  assert.match(queue.uninstrumentedWhy, /Settings > Setup > Agent extensions/);
  assert.doesNotMatch(queue.uninstrumentedWhy, /PUT \/api/);
});

// ---- clearing context: the defect this item fixes ----

/**
 * A session with a pane, and a fake terminal that counts every command run against it.
 *
 * Counted at the SUBPROCESS, below the adapter, so "nothing was typed at this agent" means
 * no command ran at all - not even the mode probe that precedes a write. A counter above
 * the adapter would be counting the policy's intentions rather than the pane's traffic.
 */
function withCountedPane(clone: string, agent: Session["agent"], screens: (string | null)[]) {
  let writes = 0;
  const session = mkSession({
    agent,
    cwd: clone,
    gitBranch: "main",
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: "%1" })],
  });
  const deps: InjectDeps = {
    pane: (s) =>
      bindSession(s, async () => {
        writes++;
        return stubRun({ stdout: "", stderr: "", code: 0 });
      }),
    capture: async () => (screens.length ? screens.shift()! : null),
    sleep: async () => {},
  };
  return { session, deps, writes: () => writes };
}

test("a harness with no clear command has NOTHING typed at it, and reports cleared:false", async () => {
  await withCapabilityNull("codex", "clearContext", async () => {
    const { clone } = mkOriginAndClone("harness-caps-clear-");
    // A pane, a live session, and `clear: true` - every precondition the old code needed
    // to send Claude's `/clear`. The capability is the only thing stopping it.
    const { session, deps, writes } = withCountedPane(clone, "codex", ["> ", "> ", "cleared"]);
    const r = await resetToOrigin(session, true, deps);
    assert.equal(r.ok, true, "the git half still lands - this is a degradation, not a failure");
    assert.equal(r.cleared, false);
    assert.equal(writes(), 0, "a harness must not be sent a slash command it does not speak");
  });
});

test("that degradation is byte-identical to asking for no clear at all", async () => {
  // The point of the whole exercise: the null capability lands on a path the callers
  // (`resetSession`, `TaskManager.assign`, the ResetModal) were already tested against,
  // rather than on a new shape they each have to learn.
  await withCapabilityNull("codex", "clearContext", async () => {
    const { clone } = mkOriginAndClone("harness-caps-clear-eq-");
    const a = withCountedPane(clone, "codex", ["> ", "> ", "cleared"]);
    const asked = await resetToOrigin(a.session, true, a.deps);
    const b = withCountedPane(clone, "codex", ["> ", "> ", "cleared"]);
    const notAsked = await resetToOrigin(b.session, false, b.deps);
    assert.deepEqual(asked, notAsked);
  });
});

test("a harness that DOES declare a clear command still clears - the other half of the pin", async () => {
  const { has } = split("clearContext");
  for (const agent of has) {
    const { clone } = mkOriginAndClone("harness-caps-clear-ok-");
    const command = capabilitiesFor(agent).clearContext!.command;
    // The read-back checks for the bytes that were typed, not for a literal "/clear" -
    // so a harness whose command is spelled differently is not reported as never having
    // echoed anything.
    const { session, deps } = withCountedPane(clone, agent, ["> ", `> ${command}`, "welcome back"]);
    const r = await resetToOrigin(session, true, deps);
    assert.equal(r.cleared, true, `${agent} declares ${command} and must be reported as having run it`);
  }
});

test("Mission tools declare a route independently of a vendor MCP client", async () => {
  for (const agent of ["claude", "codex"] as const) {
    assert.deepEqual(capabilitiesFor(agent).missionTools, { mechanism: "mcp-client", scope: "launch" });
    assert.equal(missionToolsUnavailableWhy(agent), null);
  }
  assert.deepEqual(capabilitiesFor("pi").missionTools, { mechanism: "installed-extension", scope: "machine" });
  assert.equal(capabilitiesFor("pi").mcp, null);
  assert.match(missionToolsUnavailableWhy("pi")!, /integration for Pi is not installed/);
  assert.doesNotMatch(missionToolsUnavailableWhy("pi")!, /npm run build|bundle/);
  await withCapabilityNull("codex", "missionTools", async () => {
    const { missionToolsAvailability } = await import("../src/server/mission-tools.ts");
    assert.deepEqual(await missionToolsAvailability("codex"), {
      available: false, reason: missionToolsUnavailableWhy("codex"),
    });
    assert.match(missionToolsUnavailableWhy("codex")!, /Codex has no integration/);
  });
});

test("Gemini carries Mission tools per launch on both runtimes, with no machine state", async () => {
  // Embedded: ACP `session/new` carries `mcpServers`. Terminal: the launch's private
  // `GEMINI_CLI_HOME` carries the server in a copy of the operator's settings. Neither depends
  // on what the machine has registered, so availability asks nothing of the machine.
  for (const agent of ["claude", "codex", "gemini"] as const) {
    assert.deepEqual(capabilitiesFor(agent).missionTools, { mechanism: "mcp-client", scope: "launch" });
  }
  assert.equal(missionToolsUnavailableWhy("gemini"), null);
  const { missionToolsAvailability } = await import("../src/server/mission-tools.ts");
  assert.deepEqual(await missionToolsAvailability("gemini"), { available: true, reason: null });
});

test("extensions fold skips a harness whose capability is null", async () => {
  const { extensionsDirs } = await import("../src/server/skills/reconcile.ts");
  assert.equal(extensionsDirs().length, 1);
  await withCapabilityNull("pi", "extensions", () => assert.deepEqual(extensionsDirs(), []));
});

test("resident MCP pinning is recorded only where scripts/probe-resident-mcp.ts measured it", () => {
  assert.deepEqual(HARNESS_CAPABILITIES.claude.mcpSelection, {
    mechanism: "strict-mcp-config",
    secrets: "scoped-launcher",
    allNativeSources: {
      mechanism: "lift-strict-mcp-config",
      sources: "user, local, project and plugin MCP servers and claude.ai connectors",
    },
  });
  assert.deepEqual(HARNESS_CAPABILITIES.codex.mcpSelection, {
    mechanism: "codex-home-overlay",
    secrets: "scoped-launcher",
    allNativeSources: {
      mechanism: "codex-native-home",
      sources: "user, trusted workspace, system, managed and enabled plugin MCP servers",
    },
  });
  assert.equal(HARNESS_CAPABILITIES.pi.mcpSelection, null);
  // Measured by scripts/probe-antigravity.ts (spike answer 18): a private `--gemini-dir` whose
  // `config` folder leaves out the operator's mcp_config.json, with the pinned set in
  // `session/new`. Pinned only. agy has no compaction of its own to fall back on.
  assert.deepEqual(HARNESS_CAPABILITIES.gemini.mcpSelection, {
    mechanism: "agy-gemini-dir",
    secrets: "scoped-launcher",
    allNativeSources: null,
  });
  assert.deepEqual(HARNESS_CAPABILITIES.gemini.residentCompaction, { betweenIterations: true, nativeBackstop: false });
});

test("resident skill isolation is explicitly unsupported until a full exact-set probe passes", () => {
  for (const agent of ["claude", "codex", "pi"] as const) {
    assert.equal(HARNESS_CAPABILITIES[agent].skillSelection, null);
  }
});
