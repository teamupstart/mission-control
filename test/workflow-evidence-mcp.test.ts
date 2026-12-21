import assert from "node:assert/strict";
import test from "node:test";
import { submitWorkflowEvidenceToDaemon } from "../src/mcp/workflow-evidence.ts";
import { SubmitWorkflowEvidenceSchema } from "../src/shared/protocol.ts";
import { DAEMON_PROTOCOL_CAPABILITIES } from "../src/shared/daemon-protocol.ts";

const identity = { env: {}, sessionId: "session-1", cwd: "/repo" };
const coverage = [{
  clientCriterionId: "criterion-1",
  criterion: "The focused check passes",
  proofClass: "focused_execution" as const,
  repositoryScope: "repo-01" as const,
  links: [],
}];
const artifact = {
  clientItemId: "artifact-1",
  path: ".evidence/focused.log",
  caption: "Focused test output",
  repositoryScope: "repo-01" as const,
};

type Call = { path: string; method: string; body: unknown };

function requester(supported: boolean): { calls: Call[]; request: (path: string, method: string, body?: unknown) => Promise<Response> } {
  const calls: Call[] = [];
  return {
    calls,
    request: async (path, method, body) => {
      calls.push({ path, method, body });
      if (path === "/api/health") {
        return Response.json({
          service: "mission-control",
          capabilities: supported ? ["criterion-mapped-workflow-evidence-v1"] : [],
        });
      }
      return Response.json({ artifacts: [artifact], coverage, generation: 4 });
    },
  };
}

test("criterion coverage is refused before forwarding to an unsupported daemon", async () => {
  const fake = requester(false);
  const result = await submitWorkflowEvidenceToDaemon({ coverage }, identity, fake.request);
  assert.equal(result.isError, true);
  assert.match(result.text, /Restart Mission Control/);
  assert.deepEqual(fake.calls.map((call) => call.path), ["/api/health"]);
});

test("criterion coverage is forwarded intact after a supported daemon answers", async () => {
  const fake = requester(true);
  const result = await submitWorkflowEvidenceToDaemon({ coverage }, identity, fake.request);
  assert.equal(result.isError, false);
  assert.deepEqual(fake.calls.map((call) => call.path), ["/api/health", "/mcp/workflow-evidence"]);
  assert.deepEqual(fake.calls[1]?.body, {
    ...identity,
    images: [],
    artifacts: [],
    commandOutputs: [],
    coverage,
  });
});

test("legacy evidence remains usable without probing an unsupported daemon", async () => {
  const fake = requester(false);
  const result = await submitWorkflowEvidenceToDaemon({ artifacts: [artifact] }, identity, fake.request);
  assert.equal(result.isError, false);
  assert.deepEqual(fake.calls.map((call) => call.path), ["/mcp/workflow-evidence"]);
  assert.deepEqual(fake.calls[0]?.body, {
    ...identity,
    images: [],
    artifacts: [{ kind: "text", ...artifact }],
    commandOutputs: [],
    coverage: [],
  });
});

test("combined repair requires both replacement and coverage mutation support before a single evidence POST", async () => {
  const input = {
    artifacts: [{ ...artifact, replacesClientItemId: "failed-log" }],
    coverage: [{ ...coverage[0]!, criterionId: "canonical-1", supersedes: ["prior-claim"],
      links: [{ clientItemId: artifact.clientItemId, role: "execution" as const }] }],
  };
  const { workflowEvidenceReplacements, workflowCoverageMutations } = DAEMON_PROTOCOL_CAPABILITIES;
  for (const capabilities of [[workflowEvidenceReplacements], [workflowCoverageMutations],
    [workflowEvidenceReplacements, workflowCoverageMutations]]) {
    const calls: Call[] = [];
    const result = await submitWorkflowEvidenceToDaemon(input, identity, async (path, method, body) => {
      calls.push({ path, method, body });
      return Response.json(path === "/api/health" ? { service: "mission-control", capabilities } : { generation: 3 });
    });
    assert.deepEqual(calls[0], { path: "/api/health", method: "GET", body: undefined });
    if (capabilities.length === 1) {
      assert.equal(result.isError, true);
      assert.equal(calls.length, 1);
      continue;
    }
    assert.equal(result.isError, false);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { path: "/mcp/workflow-evidence", method: "POST", body: {
      ...identity, artifacts: [{ kind: "text", ...input.artifacts[0] }], images: [], commandOutputs: [], coverage: input.coverage,
    } });
    const parsed = SubmitWorkflowEvidenceSchema.parse(calls[1]!.body);
    assert.equal(parsed.artifacts[0]?.replacesClientItemId, "failed-log");
    assert.deepEqual(parsed.coverage, input.coverage);
  }
});

test("explicit replacement links survive MCP and daemon parsing for images and text, or fail before posting", async () => {
  const input = {
    images: [{ ...artifact, clientItemId: "image-2", path: ".evidence/new.png", replacesClientItemId: "image-1" }],
    artifacts: [{ ...artifact, replacesClientItemId: "old-log" }],
  };
  const old = requester(true);
  const refused = await submitWorkflowEvidenceToDaemon(input, identity, old.request);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /replacement links/);
  assert.deepEqual(old.calls.map(call => call.path), ["/api/health"]);
  let posted: unknown;
  const result = await submitWorkflowEvidenceToDaemon(input, identity, async (path, _method, body) => {
    if (path === "/api/health") return Response.json({ service: "mission-control",
      capabilities: [DAEMON_PROTOCOL_CAPABILITIES.workflowEvidenceReplacements] });
    posted = body;
    return Response.json({ generation: 2 });
  });
  assert.equal(result.isError, false);
  const parsed = SubmitWorkflowEvidenceSchema.parse(posted);
  assert.equal(parsed.images[0]?.replacesClientItemId, "image-1");
  assert.equal(parsed.artifacts[0]?.replacesClientItemId, "old-log");
});

/**
 * The tray is the wrong number in both directions, and an author acts on this sentence.
 *
 * A claim that froze into a submission leaves the tray and stops being counted; a claim the
 * daemon accepted but could not freeze stays in it and IS counted. Reporting the tray therefore
 * made the confirmation number rise exactly when registration had least effect, which is how a
 * silently dropped claim came to be read as a registered one.
 */
test("the confirmation counts what this call registered, not what the tray holds", async () => {
  const calls: Call[] = [];
  const tray = {
    // Nothing this call sent: one stale claim left over from an earlier round, and no images.
    images: [],
    artifacts: [],
    coverage: [
      { clientCriterionId: "stale-one" },
      { clientCriterionId: "stale-two" },
      { clientCriterionId: "stale-three" },
    ],
    generation: 9,
  };
  const request = async (path: string, method: string, body?: unknown) => {
    calls.push({ path, method, body });
    if (path === "/api/health") {
      return Response.json({
        service: "mission-control",
        capabilities: ["criterion-mapped-workflow-evidence-v1"],
      });
    }
    return Response.json(tray);
  };
  const result = await submitWorkflowEvidenceToDaemon(
    { artifacts: [artifact], coverage },
    identity,
    request,
  );
  assert.equal(result.isError, false);
  assert.equal(
    result.text,
    "Registered 0 image(s), 1 text artifact(s), and 1 coverage claim(s) at generation 9.",
  );
});


for (const input of [
  { coverage: [{ ...coverage[0]!, criterionId: "canonical-1" }] },
  { coverage: [{ ...coverage[0]!, supersedes: ["old-claim"] }] },
  { withdrawClientCriterionIds: ["old-claim"] },
]) test(`coverage mutation refuses a daemon that could silently strip ${Object.keys(input)[0]}`, async () => {
  const fake = requester(true); // Supports the older coverage capability only.
  const result = await submitWorkflowEvidenceToDaemon(input, identity, fake.request);
  assert.equal(result.isError, true);
  assert.deepEqual(fake.calls.map(call => call.path), ["/api/health"]);
});

test("text withdrawal reaches a capable daemon and cannot silently disappear on an older one", async () => {
  const input = { withdrawClientItemIds: ["old"] };
  const fake = requester(true);
  assert.ok((await submitWorkflowEvidenceToDaemon(input, identity, fake.request)).isError);
  assert.deepEqual(fake.calls.map(call => call.path), ["/api/health"]);
  let posted: unknown;
  const result = await submitWorkflowEvidenceToDaemon(input, identity, async (path, _method, body) => {
    if (path === "/api/health") return Response.json({ service: "mission-control",
      capabilities: [DAEMON_PROTOCOL_CAPABILITIES.workflowTextWithdrawals] });
    posted = body;
    return Response.json({ generation: 3 });
  });
  assert.equal(result.isError, false);
  assert.deepEqual(SubmitWorkflowEvidenceSchema.parse(posted).withdrawClientItemIds, ["old"]);
});

test("text registration and withdrawal require distinct client item IDs", () => {
  const parseWithdrawal = (id: string) => SubmitWorkflowEvidenceSchema.safeParse({
    ...identity, artifacts: [{ kind: "text", ...artifact }], withdrawClientItemIds: [id],
  });
  assert.equal(parseWithdrawal("old").success, true);
  const collision = parseWithdrawal(artifact.clientItemId);
  assert.ok(!collision.success);
  assert.deepEqual(collision.error.issues.map(issue => issue.path), [["withdrawClientItemIds"]]);
  assert.match(collision.error.issues[0]!.message, /cannot be registered and withdrawn in the same call/);
});

test("coverage mutations reach a capable daemon intact", async () => {
  const input = { withdrawClientCriterionIds: ["old"], coverage: [{ ...coverage[0]!, criterionId: "c1", supersedes: ["older"] }] };
  let posted: unknown;
  const result = await submitWorkflowEvidenceToDaemon(input, identity, async (path, _method, body) => {
    if (path === "/api/health") return Response.json({ service: "mission-control", capabilities: ["workflow-coverage-mutations-v1"] });
    posted = body;
    return Response.json({ generation: 2 });
  });
  assert.equal(result.isError, false);
  assert.deepEqual(posted, { ...identity, images: [], artifacts: [], commandOutputs: [], ...input });
  assert.match(result.text, /Requested withdrawal of 1 id\(s\); unknown ids are ignored/);
  assert.doesNotMatch(result.text, /Withdrew/);
});
