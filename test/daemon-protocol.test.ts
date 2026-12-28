import assert from "node:assert/strict";
import test from "node:test";
import {
  DAEMON_PROTOCOL_CAPABILITIES,
  daemonHealthCompatibility,
  daemonHealthSupports,
  daemonHealthWorkflowDecisionChannel,
  workflowEvidenceNeedsCriterionMappedCapability,
} from "../src/shared/daemon-protocol.ts";

const capability = DAEMON_PROTOCOL_CAPABILITIES.criterionMappedWorkflowEvidence;
const executableCapability = DAEMON_PROTOCOL_CAPABILITIES.daemonExecutableEnvironment;

test("daemon health requires the named criterion-mapped evidence capability", () => {
  assert.equal(daemonHealthCompatibility(null, capability), "unreachable");
  assert.equal(
    daemonHealthCompatibility({ service: "another-service", capabilities: [capability] }, capability),
    "unreachable",
  );
  assert.equal(
    daemonHealthCompatibility({ service: "mission-control" }, capability),
    "incompatible",
  );
  assert.equal(
    daemonHealthCompatibility(
      { service: "mission-control", capabilities: [capability] },
      capability,
    ),
    "compatible",
  );
  assert.equal(daemonHealthSupports({ service: "mission-control" }, capability), false);
  assert.equal(
    daemonHealthSupports({ service: "mission-control", capabilities: [] }, capability),
    false,
  );
  assert.equal(
    daemonHealthSupports({ service: "another-service", capabilities: [capability] }, capability),
    false,
  );
  assert.equal(
    daemonHealthSupports({ service: "mission-control", capabilities: [capability] }, capability),
    true,
  );
});

test("only new workflow evidence fields require the criterion-mapped capability", () => {
  assert.equal(workflowEvidenceNeedsCriterionMappedCapability({}), false);
  assert.equal(
    workflowEvidenceNeedsCriterionMappedCapability({ commandOutputs: [{ exitCode: 0 }] }),
    false,
    "legacy evidence remains usable with an older daemon",
  );
  assert.equal(
    workflowEvidenceNeedsCriterionMappedCapability({ coverage: [{ criterion: "Rendered UI" }] }),
    true,
    "coverage must not be silently stripped by an older daemon",
  );
  assert.equal(
    workflowEvidenceNeedsCriterionMappedCapability({ commandOutputs: [{ exitCode: -15 }] }),
    true,
    "signed process exit codes must not be sent to the old nonnegative schema",
  );
});

test("executable environment adoption is an independent append-only capability", () => {
  assert.equal(
    daemonHealthCompatibility(
      { service: "mission-control", capabilities: [capability] },
      executableCapability,
    ),
    "incompatible",
  );
  assert.equal(
    daemonHealthCompatibility(
      { service: "mission-control", capabilities: [capability, executableCapability] },
      executableCapability,
    ),
    "compatible",
  );
});

test("only an explicit health answer says whether the daemon can confirm a workflow decision", () => {
  const service = "mission-control";
  assert.equal(daemonHealthWorkflowDecisionChannel({ service, workflowDecisionChannel: true }), true);
  assert.equal(daemonHealthWorkflowDecisionChannel({ service, workflowDecisionChannel: false }), false);
  // An older daemon, another service, an unreadable body or a non-boolean says nothing, and a
  // caller that is told nothing keeps trying as it always has.
  assert.equal(daemonHealthWorkflowDecisionChannel({ service }), null);
  assert.equal(daemonHealthWorkflowDecisionChannel({ service, workflowDecisionChannel: "false" }), null);
  assert.equal(daemonHealthWorkflowDecisionChannel({ service: "another-service", workflowDecisionChannel: false }), null);
  assert.equal(daemonHealthWorkflowDecisionChannel(null), null);
  assert.equal(daemonHealthWorkflowDecisionChannel("down"), null);
});
