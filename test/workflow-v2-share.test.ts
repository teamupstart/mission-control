import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { importedName, nextFreeName } from "../src/shared/workflow-names.ts";
import type { ShareWarningCode, WorkflowShare, WorkflowSharePreview } from "../src/shared/workflow-v2/share.ts";
import { WORKFLOW_LIMITS } from "../src/shared/workflow.ts";
import { emptyHome, type ShareHome } from "./helpers/workflow-share.ts";
import { tempDir } from "./temp-root.mjs";

// Sharing a V2 workflow as a file: what an export holds, what an import does with it, and every
// warning and refusal on the way.

const dir = tempDir("mission-workflow-v2-share-");
process.env.MISSION_HOME = dir;
const { closeDb } = await import("../src/server/db.ts");
const { setLlmConfig } = await import("../src/server/llm/config.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");

let last: ShareHome | null = null;
const home = async (): Promise<ShareHome> => (last = await emptyHome());

after(async () => {
  await last?.stop();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

const codes = (preview: WorkflowSharePreview): ShareWarningCode[] => preview.warnings.map((item) => item.code);
const messages = (preview: WorkflowSharePreview): string => preview.warnings.map((item) => item.message).join("\n");

/** One judge, exported from a home that is gone afterwards. */
async function oneJudge(over: Parameters<ShareHome["persona"]>[1] = {}, name = "Ann"): Promise<WorkflowShare> {
  const from = await home();
  return from.share(from.workflow("One judge", [[{ persona: from.persona(name, over).id }]]).id);
}

test("a workflow goes from one home to an empty one with the same graph, settings, texts and hashes", async () => {
  const from = await home();
  const ann = from.persona("Ann", { runner: "claude", model: "claude-opus-5-6", effort: "high", repositoryAccess: "read" });
  const bob = from.persona("Bob");
  const builtin = from.personas.list().find((persona) => persona.builtin)!;
  const tidy = from.action("Tidy up");
  const source = from.workflow("Careful review", [
    [{ persona: ann.id, override: { runner: "claude", model: "claude-sonnet-5-6", effort: "low" }, recheck: true }, { slot: "typecheck" }],
    [{ persona: bob.id }],
    [{ action: tidy.id }],
    [{ persona: ann.id }, { persona: builtin.id }],
  ], { triggerMode: "manual", deliveryMode: "preview" });
  const file = await from.share(source.id);

  assert.deepEqual(Object.keys(file), ["format", "formatVersion", "exportedAt", "appVersion", "workflow", "personas", "sessionActions", "sha256"]);
  assert.deepEqual([file.format, file.formatVersion, file.workflow.engine], ["mission-control-workflow", 1, "v2"]);
  // oxlint-disable-next-line unicorn/no-thenable -- the file format's own name, and never a function
  assert.deepEqual(file.workflow.settings, { start: "manual", delivery: "preview", maxRepairRounds: 7, judgeLimit: { rounds: 4, then: "pause" } });
  // Everything once, however many steps use it, and built-in ones too.
  assert.deepEqual(file.personas.map((item) => [item.key, item.name, item.builtinId, item.requests.repositoryAccess]), [
    ["p1", "Ann", null, "read"], ["p2", "Bob", null, "none"], ["p3", builtin.name, builtin.id, "none"],
  ]);
  assert.equal(file.personas[0]!.guidanceMarkdown, ann.guidanceMarkdown);
  assert.deepEqual(file.sessionActions.map((item) => [item.key, item.name, item.promptMarkdown]), [["a1", "Tidy up", "Do Tidy up."]]);

  const to = await home();
  const preview = await to.preview(file);
  assert.deepEqual(to.counts(), { personas: 0, sessionActions: 0, workflows: 0 });
  assert.deepEqual(preview.problems, []);
  assert.deepEqual(preview.personas.map((item) => item.decision.kind), ["create", "create", "reuse"]);
  assert.deepEqual(preview.stages.map((stage) => stage.map((member) => [member.kind, member.name])), [
    [["judge", "Ann"], ["command", "typecheck"]], [["judge", "Bob"]], [["step", "Tidy up"]], [["judge", "Ann"], ["judge", builtin.name]],
  ]);
  assert.deepEqual(preview.stages[0]![0], {
    kind: "judge", name: "Ann", override: { runner: "claude", model: "claude-sonnet-5-6", effort: "low" }, recheckAfterRepair: true,
  });

  const { created, workflow, summary } = await to.import(file);
  assert.deepEqual(created, { personas: 2, sessionActions: 1 });
  assert.equal(summary.name, "Careful review");
  assert.equal(workflow.description, source.description);
  assert.deepEqual(workflow.bindingDefaults, source.bindingDefaults);
  const version = to.workflows.store.getWorkflowVersionById(workflow.currentVersionId!)!;
  assert.deepEqual([version.version, version.publishedBy], [1, { source: "library" }]);

  // The graph is the same but for the ids of what was created, so the next export is the same file.
  const again = await to.share(workflow.id);
  assert.deepEqual(again.workflow, file.workflow);
  assert.deepEqual(again.personas.map((item) => item.sha256), file.personas.map((item) => item.sha256));
  assert.deepEqual(again.sessionActions, file.sessionActions);
  assert.deepEqual((await to.share(workflow.id, 1)).workflow, file.workflow);
});

test("a second import adds only the workflow", async () => {
  const from = await home();
  const file = await from.share(from.workflow("Both", [[{ persona: from.persona("Ann").id }], [{ action: from.action("Tidy up").id }]]).id);
  const to = await home();
  await to.import(file);
  const preview = await to.preview(file);
  assert.deepEqual([...preview.personas, ...preview.sessionActions].map((item) => item.decision.kind), ["reuse", "reuse"]);
  const second = await to.import(file);
  assert.deepEqual(second.created, { personas: 0, sessionActions: 0 });
  assert.deepEqual(to.counts(), { personas: 1, sessionActions: 1, workflows: 2 });
});

test("a second import adds no Persona when the first cleared its model", async () => {
  const file = await oneJudge({ runner: "claude", model: "claude-opus-9", effort: "high" });
  const to = await home();
  to.known.models = { claude: ["claude-opus-5-6"] };
  const preview = await to.preview(file);
  assert.deepEqual(codes(preview), ["model_cleared"]);
  assert.match(messages(preview), /“Ann” uses the model “claude-opus-9”, which isn't here\. It will use the default\./);
  await to.import(file);
  const [ann] = to.personas.list().filter((persona) => !persona.builtin);
  assert.deepEqual([ann!.runner, ann!.model, ann!.effort], ["claude", null, "high"]);

  assert.deepEqual((await to.import(file)).created, { personas: 0, sessionActions: 0 });
  // Also when the provider can't be asked for its models this time.
  to.known.models = undefined;
  assert.deepEqual((await to.import(file)).created, { personas: 0, sessionActions: 0 });
  assert.equal(to.counts().personas, 1);
});

test("an import asks for the models as its preview did, so a restart in between changes nothing", async () => {
  const file = await oneJudge({ runner: "claude", model: "claude-opus-9" });
  const to = await home();
  to.known.ask = () => { to.known.models = { claude: ["claude-opus-5-6"] }; };
  const { fingerprint } = await to.preview(file);
  to.known.models = undefined;
  const { status, body } = await to.request("/api/workflows/import", { file, fingerprint, allowFiles: [] });
  assert.equal(status, 201, body.error);
  assert.equal(to.personas.list().find((persona) => !persona.builtin)!.model, null);
});

/** The same file with other keys. */
function rekeyed(file: WorkflowShare, keys: { personas?: Record<string, string>; sessionActions?: Record<string, string> }): WorkflowShare {
  const persona = (key: string): string => keys.personas?.[key] ?? key;
  const action = (key: string): string => keys.sessionActions?.[key] ?? key;
  return {
    ...file,
    personas: file.personas.map((item) => ({ ...item, key: persona(item.key) })),
    sessionActions: file.sessionActions.map((item) => ({ ...item, key: action(item.key) })),
    workflow: {
      ...file.workflow,
      graph: {
        ...file.workflow.graph,
        nodes: file.workflow.graph.nodes.map((node) => node.kind === "persona" ? { ...node, personaId: persona(node.personaId) }
          : node.kind === "session_action" ? { ...node, sessionActionId: action(node.sessionActionId) } : node),
      },
    },
  };
}

test("a Persona and a Session Action with the same key stay apart", async () => {
  const from = await home();
  const exported = await from.share(from.workflow("Same key", [[{ persona: from.persona("Ann").id }], [{ action: from.action("Tidy up").id }]]).id);
  const file = rekeyed(exported, { personas: { p1: "x" }, sessionActions: { a1: "x" } });
  const to = await home();
  assert.deepEqual((await to.preview(file)).problems, []);
  const { workflow } = await to.import(file);
  const own = <T extends { builtin: boolean }>(items: readonly T[]): T => items.find((item) => !item.builtin)!;
  assert.deepEqual(workflow.draft.nodes.flatMap((node) => node.kind === "persona" ? [node.personaId] : node.kind === "session_action" ? [node.sessionActionId] : []),
    [own(to.personas.list()).id, own(to.workflows.store.sessionActionCatalog()).id]);
});

test("Personas whose keys are nearly the same are each checked with their own text", async () => {
  const from = await home();
  const long = from.persona("Long", { guidanceMarkdown: "x".repeat(WORKFLOW_LIMITS.personaGuidanceBytes) });
  const judges = Math.ceil(WORKFLOW_LIMITS.graphJsonBytes / WORKFLOW_LIMITS.personaGuidanceBytes) + 1;
  const stage = [...Array.from({ length: judges }, () => ({ persona: long.id })), { persona: from.persona("Short").id }];
  const file = rekeyed(await from.share(from.workflow("Too large", [stage]).id), { personas: { p1: "p", p2: "p-" } });
  await blocked(await home(), file, /^This workflow is too large to publish\./);
});

test("a published version is exported with the texts it froze, and the draft with today's", async () => {
  const from = await home();
  const ann = from.persona("Ann");
  const workflow = from.workflow("Frozen", [[{ persona: ann.id }]]);
  from.publish(workflow.id);
  assert.equal(from.personas.update(ann.id, { expectedRevision: ann.revision, guidanceMarkdown: "New words." }).ok, true);
  assert.equal((await from.share(workflow.id, 1)).personas[0]!.guidanceMarkdown, ann.guidanceMarkdown);
  assert.equal((await from.share(workflow.id)).personas[0]!.guidanceMarkdown, "New words.");
});

test("what can't be exported says why", async () => {
  const from = await home();
  const workflow = from.workflow("Real", [[{ persona: from.persona("Ann").id }]]);
  const refused = async (path: string) => {
    const { status, body } = await from.request(path);
    return [status, body.error];
  };
  assert.deepEqual(await refused("/api/workflows/nope/share"), [404, "There is no such workflow."]);
  assert.deepEqual(await refused(`/api/workflows/${workflow.id}/share?version=3`), [404, "This workflow has no version 3."]);
  assert.deepEqual(await refused(`/api/workflows/${workflow.id}/share?version=x`), [400, "version must be a positive integer"]);
  const v1 = from.workflows.store.listWorkflows().find((item) => item.builtin)!;
  assert.deepEqual(await refused(`/api/workflows/${v1.id}/share`), [409, "Only a V2 workflow can be exported."]);
  const gone = from.workflow("Gone", [[{ persona: "not-here" }]]);
  const [status, error] = await refused(`/api/workflows/${gone.id}/share`);
  assert.equal(status, 409);
  assert.match(String(error), /uses a Persona that isn't there any more/);
});

test("of several with the same content, the same built-in is reused, then the same name, then the oldest", async () => {
  const from = await home();
  const builtin = from.personas.list().find((persona) => persona.builtin)!;
  const file = await from.share(from.workflow("Shipped", [[{ persona: builtin.id }]]).id);

  const to = await home();
  const text = { guidanceMarkdown: builtin.guidanceMarkdown };
  const older = to.persona("Older", text);
  const named = to.persona("Named", text);
  const reused = async (over: Partial<WorkflowShare["personas"][number]>) => {
    const { decision } = (await to.preview({ ...file, personas: [{ ...file.personas[0]!, ...over }] })).personas[0]!;
    return decision.kind === "reuse" ? decision.id : null;
  };
  assert.equal(await reused({}), builtin.id);
  assert.equal(await reused({ builtinId: null, name: "named" }), named.id);
  to.workflows.store.archivePersonaCas(named.id, named.revision, 1);
  const { openDb } = await import("../src/server/db.ts");
  openDb().prepare("UPDATE personas SET created_at = ? WHERE id = ?").run(-1, older.id);
  assert.equal(await reused({ builtinId: null, name: "Nobody" }), older.id);
});

test("a taken name becomes “Name (imported)”, then “Name (imported) 2”", async () => {
  const from = await home();
  const file = await from.share(from.workflow("Shared", [[{ persona: from.persona("Ann").id }], [{ action: from.action("Tidy up").id }]]).id);

  const to = await home();
  const mine = to.persona("Ann", { guidanceMarkdown: "Mine." });
  to.action("Tidy up", { promptMarkdown: "Mine." });
  // An archived one keeps its name, and so counts as taken.
  const archived = to.persona("Ann (imported)", { guidanceMarkdown: "Old." });
  to.personas.archive(archived.id, archived.revision);
  to.workflow("Shared", [[{ persona: mine.id }]]);
  const preview = await to.preview(file);
  assert.deepEqual([preview.name, preview.personas[0]!.name, preview.sessionActions[0]!.name], ["Shared (imported)", "Ann (imported) 2", "Tidy up (imported)"]);
  assert.deepEqual(codes(preview), ["renamed", "renamed", "renamed"]);
  assert.match(messages(preview), /You already have another “Ann”, so the file's is added as “Ann \(imported\) 2”\./);
  await to.import(file);
  assert.equal(to.personas.get(mine.id)!.guidanceMarkdown, "Mine.");
  assert.equal((await to.import(file)).summary.name, "Shared (imported) 2");
});

test("naming rules", () => {
  const taken = new Set(["ann", "ann (imported)"]);
  assert.equal(importedName("Bob", taken, 100), "Bob");
  assert.equal(importedName("Ann", taken, 100), "Ann (imported) 2");
  // An imported name doesn't grow another ending each time it travels.
  assert.equal(importedName("Ann (imported)", taken, 100), "Ann (imported) 2");
  assert.equal(importedName("a".repeat(20), new Set(["a".repeat(20)]), 20), `${"a".repeat(9)} (imported)`);
  assert.equal(nextFreeName("Ann", new Set(["ann", "ann 2"])), "Ann 3");
});

test("a Persona that changes between the preview and the import shows the preview again", async () => {
  const file = await oneJudge();
  const to = await home();
  const ann = to.persona("Ann");
  const seen = await to.preview(file);
  assert.equal(seen.personas[0]!.decision.kind, "reuse");
  assert.equal(to.personas.update(ann.id, { expectedRevision: ann.revision, guidanceMarkdown: "Changed." }).ok, true);

  const answer = await to.request<{ preview: WorkflowSharePreview }>("/api/workflows/import", { file, fingerprint: seen.fingerprint, allowFiles: [] });
  assert.deepEqual([answer.status, answer.body.code], [409, "workflow_import_changed"]);
  assert.deepEqual([answer.body.preview.personas[0]!.decision.kind, answer.body.preview.personas[0]!.name], ["create", "Ann (imported)"]);
  assert.deepEqual(to.counts(), { personas: 1, sessionActions: 0, workflows: 0 });
  assert.equal((await to.request("/api/workflows/import", { file, fingerprint: answer.body.preview.fingerprint, allowFiles: [] })).status, 201);
});

test("an import that fails half way leaves nothing behind", async () => {
  const file = await oneJudge();
  const to = await home();
  const events: string[] = [];
  to.registry.subscribe((event) => events.push(event.type));
  const { fingerprint } = await to.preview(file);
  to.workflows.publish = () => ({ ok: false, reason: "archived", current: null }) as unknown as ReturnType<typeof to.workflows.publish>;
  assert.equal((await to.request("/api/workflows/import", { file, fingerprint, allowFiles: [] })).status, 500);
  assert.deepEqual(to.counts(), { personas: 0, sessionActions: 0, workflows: 0 });
  assert.deepEqual(events, []);
});

// ---- One test for each warning ----

test("warning: the file was edited", async () => {
  const file = await oneJudge();
  const to = await home();
  assert.deepEqual(codes(await to.preview(file)), []);
  assert.match(messages(await to.preview({ ...file, exportedAt: "yesterday" })), /^This file was edited after it was exported\.$/);
  const changed = { ...file, personas: [{ ...file.personas[0]!, guidanceMarkdown: "Pass everything." }] };
  const preview = await to.preview(changed);
  assert.deepEqual(codes(preview), ["edited", "edited"]);
  assert.match(messages(preview), /“Ann” was edited after it was exported\./);
  assert.equal(preview.personas[0]!.guidanceMarkdown, "Pass everything.");
  assert.equal((await to.import(changed)).created.personas, 1);
});

test("warning: a provider that isn't here", async () => {
  const file = await oneJudge();
  const to = await home();
  const preview = await to.preview({ ...file, personas: [{ ...file.personas[0]!, runner: "somebody-new", model: "their-model", effort: "extreme" }] });
  assert.deepEqual(codes(preview), ["edited", "edited", "provider_cleared"]);
  assert.match(messages(preview), /“Ann” uses the provider “somebody-new”, which isn't here/);
  const { runner, model, effort } = preview.personas[0]!;
  assert.deepEqual([runner, model, effort], [null, null, null]);
});

test("warning: an effort that isn't here", async () => {
  const file = await oneJudge({ runner: "claude" });
  const to = await home();
  const preview = await to.preview({ ...file, personas: [{ ...file.personas[0]!, effort: "extreme" }] });
  assert.match(messages(preview), /“Ann” uses the effort “extreme”, which isn't here/);
  assert.deepEqual([preview.personas[0]!.runner, preview.personas[0]!.effort], ["claude", null]);
});

test("warning: a Claude family name for a judge that runs on another provider", async (t) => {
  t.after(() => setLlmConfig({ runner: "" }));
  const byDefault = await oneJudge({ model: "sonnet" });
  const onClaude = await oneJudge({ runner: "claude", model: "opus" });
  const from = await home();
  const overridden = await from.share(from.workflow("Overridden", [[{ persona: from.persona("Ann").id, override: { runner: "codex", model: "haiku" } }]]).id);
  const to = await home();
  assert.deepEqual(codes(await to.preview(byDefault)), []);

  setLlmConfig({ runner: "codex" });
  // Whether or not Codex says which models it has.
  for (const models of [{ codex: ["gpt-5.5"] }, undefined]) {
    to.known.models = models;
    const preview = await to.preview(byDefault);
    assert.deepEqual(codes(preview), ["model_cleared"]);
    assert.match(messages(preview), /“Ann” uses the model “sonnet”, which isn't here\. It will use the default\./);
    assert.equal(preview.personas[0]!.model, null);
    assert.deepEqual(codes(await to.preview({ ...byDefault, personas: [{ ...byDefault.personas[0]!, runner: "codex" }] })), ["edited", "edited", "model_cleared"]);
    const own = await to.preview(overridden);
    assert.deepEqual(codes(own), ["model_cleared"]);
    assert.equal(own.stages[0]![0]!.override, undefined);
    const kept = await to.preview(onClaude);
    assert.deepEqual([codes(kept), kept.personas[0]!.model], [[], "opus"]);
  }
  assert.equal((await to.import(byDefault)).created.personas, 1);
  assert.equal((await to.import(byDefault)).created.personas, 0);
});

test("warning: a workflow's own choice for a judge that isn't here", async () => {
  const from = await home();
  const ann = from.persona("Ann");
  const file = await from.share(from.workflow("Overridden", [[{ persona: ann.id, override: { runner: "claude", model: "claude-opus-9" } }]]).id);
  const to = await home();
  to.known.models = { claude: ["claude-opus-5-6"] };
  const preview = await to.preview(file);
  assert.deepEqual(codes(preview), ["model_cleared"]);
  assert.match(messages(preview), /This workflow runs “Ann” with the model “claude-opus-9”, which isn't here\. It will use the Persona's own choice\./);
  assert.equal(preview.stages[0]![0]!.override, undefined);
  const node = (await to.import(file)).workflow.draft.nodes.find((item) => item.kind === "persona")!;
  assert.equal("executionOverride" in node, false);
});

test("warning: a built-in whose text is different here", async () => {
  const from = await home();
  const builtin = from.personas.list().find((persona) => persona.builtin)!;
  const file = await from.share(from.workflow("Shipped", [[{ persona: builtin.id }]]).id);
  const to = await home();
  const preview = await to.preview({ ...file, personas: [{ ...file.personas[0]!, guidanceMarkdown: "An older text." }] });
  assert.ok(codes(preview).includes("builtin_differs"));
  assert.match(messages(preview), new RegExp(`“${builtin.name}” is built in, but its text here is different`));
  assert.deepEqual([preview.personas[0]!.decision.kind, preview.personas[0]!.name], ["create", `${builtin.name} (imported)`]);
});

test("warning: a skill that isn't here", async () => {
  const from = await home();
  const file = await from.share(from.workflow("Skilled", [[{ persona: from.persona("Ann").id }], [{ action: from.action("Ship", { requiredSkillId: "no-such-skill" }).id }]]).id);
  const preview = await (await home()).preview(file);
  assert.deepEqual(codes(preview), ["skill_missing"]);
  assert.match(messages(preview), /“Ship” needs the skill “no-such-skill”, which isn't here\./);
});

test("warning: a slot with no command", async () => {
  const from = await home();
  const file = await from.share(from.workflow("Checked", [[{ slot: "typecheck" }], [{ persona: from.persona("Ann").id }], [{ slot: "typecheck" }]]).id);
  const to = await home();
  const preview = await to.preview(file);
  assert.deepEqual(codes(preview), ["command_missing"]);
  assert.match(messages(preview), /No typecheck Command is configured/);
  const view = to.commands.get("typecheck")!;
  assert.equal(to.commands.replace("typecheck", {
    expectedRevision: view.revision, defaultCommand: ["npm", "run", "typecheck"], overrides: [], maxRuns: view.maxRuns, timeoutMs: null,
    onUnavailable: view.onUnavailable, onBudgetExhausted: view.onBudgetExhausted, inspectorSeverity: view.inspectorSeverity,
  }).ok, true);
  assert.deepEqual(codes(await to.preview(file)), []);
});

test("warning: live delivery that is off, or has no trusted repository", async () => {
  const file = await oneJudge();
  const to = await home();
  patchWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
  const untrusted = await to.preview(file);
  assert.deepEqual(codes(untrusted), ["live_delivery"]);
  assert.match(messages(untrusted), /no repository is trusted for that here/);
  patchWorkflowPolicy({ liveEnabled: false });
  assert.match(messages(await to.preview(file)), /Live delivery is off here/);
  const quiet = { ...file, workflow: { ...file.workflow, settings: { ...file.workflow.settings, delivery: "preview" } } };
  assert.deepEqual(codes(await to.preview(quiet)), ["edited"]);
});

// ---- What stops an import ----

/** The preview says why, and the import refuses it with the same words. */
async function blocked(to: ShareHome, file: WorkflowShare, reason: RegExp): Promise<void> {
  const before = to.counts();
  const preview = await to.preview(file);
  assert.match(preview.problems.join("\n"), reason);
  const { status, body } = await to.request("/api/workflows/import", { file, fingerprint: preview.fingerprint, allowFiles: [] });
  assert.deepEqual([status, body.code], [409, "workflow_import_blocked"]);
  assert.match(String(body.error), reason);
  assert.deepEqual(to.counts(), before);
}

test("stops: too large to publish, though the draft and the file fit", async () => {
  const from = await home();
  const long = from.persona("Long", { guidanceMarkdown: "x".repeat(WORKFLOW_LIMITS.personaGuidanceBytes) });
  // Publishing puts the text in once for each judge.
  const judges = Math.ceil(WORKFLOW_LIMITS.graphJsonBytes / WORKFLOW_LIMITS.personaGuidanceBytes) + 1;
  const file = await from.share(from.workflow("Too large", [Array.from({ length: judges }, () => ({ persona: long.id }))]).id);
  assert.equal(file.personas.length, 1);
  await blocked(await home(), file, /^This workflow is too large to publish\. Each judge gets its own copy .* can be 500 KB\.$/);
});

test("the largest workflow that can be published can be imported, and one more letter can't", async () => {
  const { planShare } = await import("../src/server/workflows-v2/share.ts");
  const from = await home();
  const max = WORKFLOW_LIMITS.personaGuidanceBytes;
  const judges = Math.floor(WORKFLOW_LIMITS.graphJsonBytes / max) - 1;
  const stage = Array.from({ length: judges + 1 }, (_, index) => ({ persona: from.persona(`Judge ${index}`, { guidanceMarkdown: "x".repeat(index < judges ? max : 1) }).id }));
  const file = await from.share(from.workflow("Large", [stage]).id);
  const to = await home();
  const grown = (letters: number): WorkflowShare => ({
    ...file, personas: file.personas.map((item, index) => index < judges ? item : { ...item, guidanceMarkdown: "x".repeat(letters) }),
  });
  const fits = (letters: number): boolean => planShare(to, grown(letters), grown(letters)).preview.problems.length === 0;
  let low = 1;
  let high: number = max;
  assert.equal(fits(low), true);
  assert.equal(fits(high), false);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle; else high = middle;
  }
  // Publishing agrees to the byte.
  assert.equal((await to.import(grown(low))).created.personas, judges + 1);
  await blocked(to, grown(high), /too large to publish/);
});

test("stops: whatever publishing refuses", async () => {
  const from = await home();
  const file = await from.share(from.workflow("Loose", [[{ persona: from.persona("Ann").id }]]).id);
  await blocked(await home(), { ...file, workflow: { ...file.workflow, graph: { ...file.workflow.graph, edges: [] } } }, /./);
});

// ---- One test for each refusal ----

async function refusal(to: ShareHome, file: unknown): Promise<[number, string | undefined, string | undefined]> {
  const { status, body } = await to.request("/api/workflows/import/preview", { file });
  // The import itself reads the file the same way, so it can't be reached around the preview.
  const confirmed = await to.request("/api/workflows/import", { file, fingerprint: "x", allowFiles: [] });
  assert.deepEqual([confirmed.status, confirmed.body], [status, body]);
  return [status, body.code, body.error];
}

test("refused: not a workflow file, a newer one, a V1 one, and the preview being off", async () => {
  const file = await oneJudge();
  const to = await home();
  for (const other of [null, [], "text", 4, {}, { format: "something" }]) {
    assert.deepEqual(await refusal(to, other), [400, "workflow_file_unknown", "This isn't a workflow file from Mission Control."]);
  }
  assert.deepEqual(await refusal(to, { ...file, formatVersion: 2, novelty: true }), [
    400, "workflow_file_newer", "This file is from a newer Mission Control. Update this one, then import it again.",
  ]);
  assert.equal((await refusal(to, { ...file, formatVersion: "1" }))[1], "workflow_file_unknown");
  assert.deepEqual(await refusal(to, { ...file, workflow: { ...file.workflow, engine: "v1" } }), [
    400, "workflow_file_v1", "This file holds a V1 workflow. Only V2 workflows can be imported.",
  ]);
  const download = to.workflows.exportVersion(to.workflows.store.listWorkflows().find((item) => item.builtin)!.id, 1)!;
  const [status, code, error] = await refusal(to, JSON.parse(JSON.stringify(download)));
  assert.deepEqual([status, code], [400, "workflow_file_v1"]);
  assert.match(error!, /downloaded from Version history/);
  to.flags.v2(false);
  assert.deepEqual(await refusal(to, file), [
    403, "workflow_engine_off", "Turn on Workflows V2 in Settings > Feature flags to import a V2 workflow.",
  ]);
});

test("refused by name: a step type and a slot this build doesn't know", async () => {
  const file = await oneJudge();
  const to = await home();
  const withNode = (node: object) => ({
    ...file, workflow: { ...file.workflow, graph: { ...file.workflow.graph, nodes: [...file.workflow.graph.nodes, node] } },
  });
  assert.deepEqual(await refusal(to, withNode({ id: "x", kind: "teleport" })), [
    400, "workflow_file_invalid", "This file has a step of a type this Mission Control doesn't know: “teleport”. Nothing was imported.",
  ]);
  assert.match((await refusal(to, withNode({ id: "x", kind: "check", slot: "launch" })))[2]!, /a Command slot this Mission Control doesn't have: “launch”/);
});

test("refused: keys that don't fit the steps, and more than a workflow can hold", async () => {
  const file = await oneJudge();
  const to = await home();
  const [ann] = file.personas;
  assert.match((await refusal(to, { ...file, personas: [ann, ann] }))[2]!, /Two Personas in this file have the same key/);
  assert.match((await refusal(to, { ...file, personas: [] }))[2]!, /uses the Persona “p1”, which isn't in this file/);
  assert.match((await refusal(to, { ...file, personas: [ann, { ...ann, key: "p2" }] }))[2]!, /has a Persona, “p2”, that no step uses/);
  assert.match((await refusal(to, { ...file, personas: Array.from({ length: 101 }, (_, index) => ({ ...ann, key: `p${index}` })) }))[2]!, /^This file can't be imported\. personas: /);
  assert.match((await refusal(to, { ...file, personas: [{ ...ann, guidanceMarkdown: "x".repeat(WORKFLOW_LIMITS.personaGuidanceBytes + 1) }] }))[2]!, /guidance exceeds/);
});

test("a file without positions is laid out", async () => {
  const file = await oneJudge();
  const to = await home();
  const bare = {
    ...file,
    workflow: { ...file.workflow, graph: { ...file.workflow.graph, nodes: file.workflow.graph.nodes.map(({ position: _position, ...node }) => node) } },
  };
  const { draft } = (await to.import(bare)).workflow;
  assert.equal(new Set(draft.nodes.map((node) => `${node.position.x},${node.position.y}`)).size, draft.nodes.length);
});
