import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Task } from "../src/shared/types.ts";
import type { PullRequestDraft } from "../src/shared/pull-request-writing.ts";
import { withInspectorGate } from "../src/shared/workflow-lifecycle.ts";
import { BUILTIN_SESSION_ACTION_SOURCES } from "../src/server/workflows/builtin-session-actions.generated.ts";
import { LEGACY_PULL_REQUEST_PROMPT } from "../src/server/workflows/pull-request-guidance-snapshot.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { captureWorktreeTree } from "../src/server/git/worktree-tree.ts";
import { tempDir } from "./temp-root.mjs";
import type { Harness } from "./helpers/session-action-harness.ts";
import { prCreationFixture } from "./helpers/pr-creation-fixture.ts";
import { deferred } from "./helpers/deferred.ts";

const reservation = createServer();
await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
const address = reservation.address();
assert(address && typeof address !== "string");
const { port } = address;
await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
process.env.MISSION_PORT = String(port);
const skillHome = tempDir("pr-workflow-mcp-skills-");
for (const agent of ["CLAUDE", "CODEX", "PI", "GEMINI"]) process.env[`${agent}_SKILLS_DIR`] = join(skillHome, agent);
const {
  getWorkflowPolicy, harness, home, observeCleanInspectorReview, runToAction, SETTLED, setWorkflowPolicy,
  waitFor, waitingActionAttemptId, WorkflowContextSnapshotSchema,
} = await import("./helpers/session-action-harness.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { applySkillsConfig, getSkillsConfig, pullRequestWritingSetting, setSkillsConfig, updatePullRequestWriting } = await import("../src/server/skills/config.ts");
const { workflowPullRequestPolicySections } = await import("../src/server/skills/pull-request-policy.ts");
const { provisionSessionScoutCredential, sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { PullRequestDraftSchema, PullRequestWritingReadResultSchema } = await import("../src/shared/pull-request-writing.ts");
const { getInspectorPr, openDb, recordInspectorPrLineage, updateInspectorPr } = await import("../src/server/db.ts");
const { adoptPr } = await import("../src/server/inspector/worker.ts");
const { renderPrHandoff } = await import("../src/server/workflows/feedback.ts");
const { readPullRequestPublication } = await import("../src/server/workflows/pull-request-readback.ts");
const { readUnchangedRepository } = await import("../src/server/workflows/unchanged-repository.ts");
const { buildPersonaPrompt } = await import("../src/server/workflows/prompt.ts");

test.before(() => {
  // Install using the harness's fixture clock so every session can use the current wrapper.
  assert.deepEqual(applySkillsConfig({ enabled: true, globalInstall: true }, 1).refused, []);
});

const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled });
const changeWriting = (markdown: string | null) =>
  assert.equal(updatePullRequestWriting({ expectedRevision: pullRequestWritingSetting().revision, markdown }), true);

async function stageReviewedCandidate(h: Harness, candidate: PullRequestDraft["candidate"]) {
  const session = h.registry.getSession(h.sessionId)!;
  const binding = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
  assert.ok(binding.ok, JSON.stringify(binding));
  const scope = { version: 1 as const, repoSlot: "repo-01" };
  const reader = h.manager.pullRequestWriting;
  const selected = await reader.read(session, { ...scope, operation: "draft" });
  assert.equal(selected.workflow, true);
  await reader.stage(session, { ...scope, candidate, digest: selected.writing.digest });
  return { binding: binding.value, session, scope };
}

test("revoking Live ensemble review during draft Preflight blocks the external submission", async t => {
  const workflowPolicy = getWorkflowPolicy();
  const liveReview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "ensemble-live-review", enabled });
  preview(true);
  liveReview(true);
  t.after(() => { setWorkflowPolicy(workflowPolicy); liveReview(false); preview(false); });
  const assess = t.mock.fn(async () => {
    setWorkflowPolicy({ repoAllowlist: [] });
    return { kind: "ok" as const, value: { verdict: "pass" as const, summary: "The draft follows the selected instructions." } };
  });
  const h = await harness("live-ensemble-pr-preflight", { pullRequest: true, assessPullRequestDraft: assess });
  t.after(() => h.stop());
  h.reportIdle();
  const head = h.full(h.head.sha);
  h.captureHead.sha = head;
  const source = { kind: "ensemble" as const, sourceId: "ensemble-pr-preflight", resultId: "winner" };
  const bound = h.manager.ensureExternalBinding({ source, workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok, JSON.stringify(bound));
  const bindingId = bound.value.binding.id;
  const session = h.registry.getSession(h.sessionId)!;
  const scope = { version: 1 as const, repoSlot: "repo-01" };
  const reader = h.manager.pullRequestWriting;
  const selected = await reader.read(session, { ...scope, operation: "draft" });
  await reader.stage(session, { ...scope, digest: selected.writing.digest,
    candidate: { title: "fix(api): handle the reviewed response", body: "## Impact" } });

  const result = await h.manager.submitExternal(bindingId, {
    source, expectation: { expectedHeadSha: head, requireCleanWorktree: true },
  });
  assert.equal(assess.mock.callCount(), 1);
  assert.ok(!result.ok && result.reason === "unsupported_mode", JSON.stringify(result));
  assert.match(result.message, /Settings → Trust/);
  const run = h.store.activeRunForBinding(bindingId)!;
  assert.equal(run.currentPhase, "capture_error");
  assert.equal(h.store.latestSubmission(run.id)!.status, "failed");
  assert.deepEqual(h.store.listDeliveries(run.id), []);
});

function fakeGithubReadback(t: TestContext) {
  const directory = tempDir("writing-github-readback-");
  const binary = join(directory, "gh");
  const response = join(directory, "response.json");
  const publicationResponse = join(directory, "publication.json");
  const publicationHeld = join(directory, "hold-publication-response");
  const branchMatches = join(directory, "branch-matches.json");
  const defaultBranch = join(directory, "default-branch.json");
  const baseMatches = join(directory, "base-matches.json");
  const matchedBase = join(directory, "matched-base");
  const branchExitCode = join(directory, "branch-exit-code");
  const held = join(directory, "hold-response");
  const cursors = join(directory, "cursors.txt");
  const calls = join(directory, "calls.txt");
  const writeBranchResponse = (stdout: string, exitCode = 0) => {
    writeFileSync(branchMatches, stdout);
    writeFileSync(branchExitCode, `${exitCode}\n`);
  };
  writeBranchResponse("[]");
  writeFileSync(cursors, "");
  writeFileSync(calls, "");
  writeFileSync(binary, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
if test "$1" = pr && test "$2" = list; then
  while test "$#" -gt 0; do
    if test "$1" = --base; then
      if test "$2" = "$(cat '${matchedBase}')"; then exec cat '${baseMatches}'; fi
      echo '[]'
      exit 0
    fi
    shift
  done
  cat '${branchMatches}' || exit 1
  read -r code < '${branchExitCode}'
  exit "$code"
fi
if test "$1" = repo && test "$2" = view; then
  exec cat '${defaultBranch}'
fi
test "$1" = api && test "$2" = graphql || exit 1
number=""
readback=""
for arg do
  case "$arg" in
    number=*) number=\${arg#number=} ;;
    query=*'nodes{ id url body updatedAt author'*) readback=1 ;;
    after=*)
      cursor=\${arg#after=}
      printf '%s\\n' "$cursor" >> '${cursors}'
      exec cat '${response}.'"$cursor"
      ;;
  esac
done
while test -f '${held}'; do sleep 0.02; done
if test "$readback" = 1 && test -f '${publicationResponse}'; then
  while test -f '${publicationHeld}'; do sleep 0.02; done
  exec cat '${publicationResponse}'
fi
if test -f '${response}.pr-'"$number"; then
  exec cat '${response}.pr-'"$number"
fi
cat '${response}'
`, { mode: 0o755 });
  const previous = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = binary;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previous;
  });
  return {
    writeBranchResponse,
    writeBranchMatches(pullRequests: unknown[]) {
      writeBranchResponse(JSON.stringify(pullRequests));
    },
    writeBaseMatches(pullRequests: unknown[], base = "main") {
      writeFileSync(defaultBranch, JSON.stringify({ defaultBranchRef: { name: "main" } }));
      writeFileSync(matchedBase, base);
      writeFileSync(baseMatches, JSON.stringify(pullRequests));
    },
    write(pullRequest: unknown, cursor?: string) {
      writeFileSync(cursor === undefined ? response : `${response}.${cursor}`,
        JSON.stringify({ data: { repository: { pullRequest } } }));
    },
    writeForNumber(number: number, pullRequest: unknown) {
      writeFileSync(`${response}.pr-${number}`, JSON.stringify({ data: { repository: { pullRequest } } }));
    },
    writePublication(pullRequest: unknown) {
      writeFileSync(publicationResponse, JSON.stringify({ data: { repository: { pullRequest } } }));
    },
    fail(cursor?: string) {
      writeFileSync(cursor === undefined ? response : `${response}.${cursor}`,
        JSON.stringify({ errors: [{ message: "GitHub temporarily unavailable" }] }));
    },
    holdResponse() {
      writeFileSync(held, "");
      return () => rmSync(held, { force: true });
    },
    holdPublicationResponse() {
      writeFileSync(publicationHeld, "");
      return () => rmSync(publicationHeld, { force: true });
    },
    requestedCursors() {
      return readFileSync(cursors, "utf8").split("\n").filter(Boolean);
    },
    calls() {
      return readFileSync(calls, "utf8").split("\n").filter(Boolean);
    },
  };
}

function allowFixtureCheckout(t: TestContext, checkout: string) {
  const policy = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policy.repoAllowlist, checkout] });
  t.after(() => { setWorkflowPolicy(policy); });
}

function signedWorkflowLocator(t: TestContext, h: Harness) {
  const session = h.registry.getSession(h.sessionId)!;
  const episode = h.registry.workEpisodeForSession(session.id);
  assert.ok(episode && session.cwd);
  const paths = provisionSessionScoutCredential({
    sessionId: session.id, episodeId: episode.episodeId, taskId: h.registry.taskForSession(session.id, session.cwd)?.id ?? null,
    pid: session.pid, agentSessionId: session.agentSessionId, cwd: session.cwd,
  });
  t.after(() => { for (const path of paths) rmSync(path, { force: true }); });
  return sessionScoutCredentialLocator(session.id);
}

function registerDraftClaim(h: Harness, noteKey: string, checkout: string, criterionId?: string) {
  const command = "node --test reviewed-draft.test.ts";
  const output = "verified the reviewed response\n";
  h.store.stageWorkflowEvidence(noteKey, [{
    id: `reviewed-draft-command-${h.sessionId}`, clientItemId: "draft-test", sourceKind: "command", evidenceKind: "text",
    sourceRoot: checkout, sourceLocator: command, inlineContent: output, commandExitCode: 0,
    displayName: command, caption: "The response is unchanged", repositoryScope: "repo-01", mimeType: "text/plain",
    bytes: Buffer.byteLength(output), sha256: createHash("sha256").update(output).digest("hex"),
  }], Date.now(), null, [{
    id: `reviewed-draft-claim-${h.sessionId}`, clientCriterionId: "draft-review", criterionId,
    criterion: "The response described in the draft is verified",
    sourceRoot: checkout, proofClass: "focused_execution", repositoryScope: "repo-01",
    links: [{ clientItemId: "draft-test", role: "execution" }],
  }]);
}

test("signed MCP stages the exact repository draft and Preflight reviews it even with directly mapped evidence", async t => {
  const checkout = tempDir("pr-workflow-mcp-checkout-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => { changeWriting(null); preview(false); });
  const markdown = "Title describes the change. Use Customer impact and leave supporting notes in a comment.";
  changeWriting(markdown);
  const prompts: string[] = [];
  let reconciliations = 0;
  const h = await harness("signed-workflow-writing", {
    pullRequest: true, checkout, evidenceReadinessPolicy: "criterion_mapped_v1",
    reconcileContext: async () => {
      reconciliations++;
      return { kind: "ok", value: { criterionMappings: [] } };
    },
    assessPullRequestDraft: async prompt => {
      prompts.push(prompt);
      return { kind: "ok", value: { verdict: "pass", summary: "The draft follows the selected instructions." } };
    },
  });
  t.after(() => h.stop());
  const session = h.registry.getSession(h.sessionId)!;
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
  assert.ok(bound.ok, JSON.stringify(bound));
  const fixture = await prCreationFixture(h.registry, home, { workflows: h.manager, port });
  t.after(() => fixture.close());
  const signed = await fixture.connect(signedWorkflowLocator(t, h));
  const unsigned = await fixture.connect();
  const scope = { version: 1, repoSlot: "repo-01" };
  const read = await signed.callTool({ name: "get_pull_request_writing", arguments: { ...scope, operation: "draft" } });
  assert.notEqual(read.isError, true, JSON.stringify(read));
  const selected = PullRequestWritingReadResultSchema.parse(JSON.parse((read.content as { text: string }[])[0]!.text));
  assert.equal(selected.workflow, true);
  assert.equal(selected.writing.markdown, markdown);
  assert.equal(selected.writing.digest, createHash("sha256").update(markdown).digest("hex"));
  const candidate = {
    title: "fix(api): keep the reviewed response",
    body: "## Customer impact\n\nKeep the response stable.\n\n```text\nexample\n```",
    comment: "Supporting notes for the reviewer.",
  };
  const input = { ...scope, digest: selected.writing.digest, candidate };
  const staged = await signed.callTool({ name: "stage_pull_request_draft", arguments: input });
  assert.notEqual(staged.isError, true, JSON.stringify(staged));
  assert.deepEqual(JSON.parse((staged.content as { text: string }[])[0]!.text), { staged: true });
  const refused = await unsigned.callTool({ name: "stage_pull_request_draft", arguments: {
    ...input, candidate: { ...candidate, title: "fix(api): unsigned replacement" },
  } });
  assert.equal(refused.isError, true);
  assert.match((refused.content as { text: string }[])[0]!.text, /A signed, registered Mission Control session is required/);

  registerDraftClaim(h, bound.value.noteKey, checkout, "criterion-reviewed-content");
  const submitted = await h.manager.submit(bound.value.id, { requestId: "submit-signed-draft" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const submission = h.store.latestSubmission(submitted.value.run.id)!;
  const { pullRequestDraft: draft } = WorkflowContextSnapshotSchema.parse(submission.context);
  assert.equal(draft?.repoSlot, selected.repoSlot);
  assert.deepEqual(draft.writing, selected.writing);
  assert.deepEqual(draft.candidate, candidate);
  assert.equal(submission.readiness?.status, "ready");
  assert.equal(submission.readiness.criteria[0]?.matchedClientCriterionId, "draft-review");
  assert.equal(reconciliations, 0);
  assert.equal(prompts.length, 1);
  const review = /reviewed-pull-request-draft-untrusted[^\n]*\n\n([^\n]+)/.exec(prompts[0]!);
  assert.ok(review, prompts[0]);
  assert.deepEqual(JSON.parse(review[1]!), { repoSlot: selected.repoSlot, ...selected.writing, candidate });
  assert.match(prompts[0]!, /Do not require any default heading names/);
  assert.match(prompts[0]!, /The response is unchanged/);
  const capture = h.store.listEvents(submitted.value.run.id).find(event => event.kind === "submission_captured");
  assert.partialDeepStrictEqual(capture?.payload, {
    pullRequestDraftPreflight: { writingDigest: selected.writing.digest, summary: "The draft follows the selected instructions." },
  });

  await t.test("a signed repair reads the frozen instructions and stages a correction despite live override corruption", async () => {
    const settings = getSkillsConfig();
    try {
      openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'")
        .run(JSON.stringify({ ...settings, pullRequestSkillMarkdown: "\0" }));
      const read = await signed.callTool({ name: "get_pull_request_writing", arguments: { ...scope, operation: "draft" } });
      assert.notEqual(read.isError, true, JSON.stringify(read));
      assert.deepEqual(PullRequestWritingReadResultSchema.parse(JSON.parse((read.content as { text: string }[])[0]!.text)), selected);
      const corrected = { ...candidate, comment: "Corrected supporting notes." };
      const stage = await signed.callTool({ name: "stage_pull_request_draft", arguments: { ...input, candidate: corrected } });
      assert.notEqual(stage.isError, true, JSON.stringify(stage));
      assert.deepEqual(h.store.readRunPullRequestDraft(bound.value.id, submitted.value.run.id)?.candidate, corrected);
      assert.deepEqual(WorkflowContextSnapshotSchema.parse(h.store.getSubmission(submission.id)!.context).pullRequestDraft, draft);
    } finally {
      setSkillsConfig(settings);
    }
  });
});

test("Preflight reports the saved skill's missing migration note and accepts a corrected draft under the original pin", async t => {
  const checkout = tempDir("pr-workflow-preflight-content-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => { changeWriting(null); preview(false); });
  const selectedMarkdown = "Use Impact and Verification headings. Include a migration note in the PR body. Place screenshot evidence in a comment.";
  const migrationNote = "Migration note: no database migration is needed.";
  const h = await harness("workflow-preflight-content", {
    pullRequest: true, checkout, evidenceReadinessPolicy: "criterion_mapped_v1",
    assessPullRequestDraft: async prompt => {
      assert.match(prompt, /Include a migration note in the PR body/);
      return prompt.includes(migrationNote)
        ? { kind: "ok", value: { verdict: "pass", summary: "The migration note is ready." } }
        : { kind: "ok", value: { verdict: "needs_changes", summary: "Add the required migration note." } };
    },
  });
  t.after(() => h.stop());
  const fixture = await prCreationFixture(h.registry, home, { workflows: h.manager, port });
  t.after(() => fixture.close());
  await fixture.setWriting(selectedMarkdown);
  const candidate = { title: "fix(api): keep the reviewed response", body: "## Impact\n\nKeep the response stable.\n\n## Verification\n\nAPI tests passed." };
  const { binding, session, scope } = await stageReviewedCandidate(h, candidate);
  registerDraftClaim(h, binding.noteKey, checkout, "criterion-reviewed-content");
  const first = await h.manager.submit(binding.id, { requestId: "submit-incomplete-draft" });
  assert.equal(first.ok, true, JSON.stringify(first));
  const run = h.store.activeRunForBinding(binding.id)!;
  assert.equal(run.status, "waiting_for_session");
  assert.equal(run.currentPhase, "pull_request_draft_preflight");
  const waiting = h.store.latestSubmission(run.id)!;
  assert.equal(waiting.status, "waiting_for_session");
  assert.deepEqual(h.store.listAttempts(waiting.id), []);
  await waitFor(() => h.store.listDeliveries(run.id).some(d => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "the draft preflight repair packet was not delivered");
  const preflightDelivery = h.store.listDeliveries(run.id).find(d => d.kind === "pull_request_draft_preflight")!;
  assert.match(preflightDelivery.payload, /Add the required migration note/);

  const read = await h.manager.pullRequestWriting.read(session, { ...scope, operation: "draft" });
  assert.equal(read.writing.markdown, selectedMarkdown);
  await fixture.setWriting("Use this only for new drafts.");
  const corrected = { ...candidate, body: `${candidate.body}\n\n${migrationNote}` };
  await h.manager.pullRequestWriting.stage(session, { ...scope, candidate: corrected, digest: read.writing.digest });
  const next = await h.manager.resubmit(run.id, { requestId: "submit-corrected-draft" });
  assert.ok(next.ok, JSON.stringify(next));
  assert.equal(next.value.submission.round, 1);
  assert.equal(next.value.submission.segment, 1);
  assert.equal(next.value.submission.refinementReason, "pull_request_draft_preflight");
  const draft = WorkflowContextSnapshotSchema.parse(next.value.submission.context).pullRequestDraft;
  assert.deepEqual(draft?.candidate, corrected);
  assert.deepEqual(draft?.writing, read.writing);
  await waitFor(() => h.store.listDeliveries(run.id).some(d => d.kind === "session_action" && d.state === "delivered"),
    "the corrected draft did not advance to the Pull Request action");
});

test("a repair must reaffirm its candidate for a changed checkout under the original writing pin", async t => {
  const checkout = tempDir("pr-workflow-stale-candidate-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=feature");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "Reviewed work");
  writeFileSync(join(checkout, "response.txt"), "First review\n");
  allowFixtureCheckout(t, checkout);
  preview(true);
  changeWriting("Use Customer impact and Verification headings.");
  t.after(() => { changeWriting(null); preview(false); });
  const h = await harness("workflow-stale-candidate", { pullRequest: true, checkout, capturePullRequestCandidateCheckout: captureWorktreeTree });
  t.after(() => h.stop());
  h.captureHead.sha = git("rev-parse", "HEAD");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  h.setVerdict(() => "fail");
  const candidate = { title: "fix(api): keep the reviewed response", body: "## Customer impact\n\n## Verification" };
  const { binding, scope } = await stageReviewedCandidate(h, candidate);
  const submitted = await h.manager.submit(binding.id, { requestId: "original-review" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const { run } = submitted.value;
  await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_session", "Persona did not request a repair");
  const original = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(run.id)!.context).pullRequestDraft!;
  assert.deepEqual(original.candidate, candidate);

  writeFileSync(join(checkout, "response.txt"), "Repaired response\n");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  changeWriting("Use this only for new drafts.");
  h.setVerdict(() => "pass");
  const stale = await h.manager.resubmit(run.id, { requestId: "changed-checkout-without-staging" });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /not staged for this checkout state.*Restage or reaffirm/);
  const failed = h.store.latestSubmission(run.id)!;
  assert.equal(failed.status, "failed");
  assert.deepEqual(h.store.listAttempts(failed.id), []);
  assert.equal(h.store.listDeliveries(run.id).some(delivery => delivery.kind === "session_action"), false);

  const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
  t.after(() => fixture.close());
  const signed = await fixture.connect(signedWorkflowLocator(t, h));
  const read = await signed.callTool({ name: "get_pull_request_writing", arguments: { ...scope, operation: "draft" } });
  assert.notEqual(read.isError, true, JSON.stringify(read));
  assert.deepEqual(PullRequestWritingReadResultSchema.parse(JSON.parse((read.content as { text: string }[])[0]!.text)).writing,
    original.writing);
  const stage = await signed.callTool({ name: "stage_pull_request_draft", arguments: {
    ...scope, candidate, digest: original.writing.digest,
  } });
  assert.notEqual(stage.isError, true, JSON.stringify(stage));
  const repaired = await h.manager.resubmit(run.id, { requestId: "changed-checkout-reaffirmed" });
  assert.ok(repaired.ok, JSON.stringify(repaired));
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(repaired.value.submission.context).pullRequestDraft, original);
  await waitFor(() => h.store.listDeliveries(run.id).some(delivery => delivery.kind === "session_action" && delivery.state === "delivered"),
    "the reaffirmed draft did not advance to publication");
});

test("Preflight rejects a schema-valid frozen draft that no longer matches its run's writing pin", async t => {
  preview(true);
  changeWriting("Use a Customer impact heading.");
  t.after(() => { changeWriting(null); preview(false); });
  let replacePin = () => {};
  let reconciliations = 0;
  let assessments = 0;
  const h = await harness("workflow-preflight-mismatched-pin", {
    pullRequest: true, evidenceReadinessPolicy: "criterion_mapped_v1",
    beforeReadContext: () => replacePin(),
    reconcileContext: async () => {
      reconciliations++;
      return { kind: "ok", value: { criterionMappings: [] } };
    },
    assessPullRequestDraft: async () => {
      assessments++;
      return { kind: "ok", value: { verdict: "pass", summary: "The draft is ready." } };
    },
  });
  t.after(() => h.stop());
  const candidate = { title: "fix(api): keep the reviewed response", body: "## Customer impact" };
  const { binding } = await stageReviewedCandidate(h, candidate);
  registerDraftClaim(h, binding.noteKey, "/repo");
  let replacements = 0;
  replacePin = () => {
    const run = h.store.activeRunForBinding(binding.id)!;
    const pinned = h.store.readRunPullRequestDraft(binding.id, run.id)!;
    PullRequestDraftSchema.parse({
      repoSlot: pinned.repoSlot, repoRoot: pinned.repoRoot, checkout: pinned.checkout,
      writing: pinned.writing, candidate: pinned.candidate,
    });
    const markdown = "Use a Rollout heading.";
    const corrupt = { ...pinned, writing: {
      ...pinned.writing, markdown, digest: createHash("sha256").update(markdown).digest("hex"),
    } };
    openDb().prepare("UPDATE workflow_pull_request_drafts SET draft_json = ? WHERE run_id = ?")
      .run(JSON.stringify(corrupt), run.id);
    replacements++;
  };
  const submitted = await h.manager.submit(binding.id, { requestId: "submit-mismatched-pin" });
  assert.equal(submitted.ok, false);
  assert.match(submitted.message, /reviewed draft does not match this run's writing pin/);
  assert.ok(replacements > 0);
  assert.equal(reconciliations, 0);
  assert.equal(assessments, 0);
  const run = h.store.activeRunForBinding(binding.id)!;
  assert.equal(run.currentPhase, "capture_error");
  const submission = h.store.latestSubmission(run.id)!;
  assert.equal(submission.readiness ?? null, null);
  assert.deepEqual(h.store.listAttempts(submission.id), []);
  assert.deepEqual(h.store.listDeliveries(run.id), []);
});

test("unavailable Preflight blocks review and retries the same capture with the restaged candidate", async t => {
  const checkout = tempDir("unavailable-pr-preflight-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  changeWriting("Use a Customer impact heading.");
  t.after(() => { changeWriting(null); preview(false); });
  const prompts: string[] = [];
  let available = false;
  const h = await harness("workflow-preflight-unavailable", {
    pullRequest: true, checkout, publicationEvidence: true,
    assessPullRequestDraft: async prompt => {
      prompts.push(prompt);
      if (!available) throw new Error("Fixture assessor unavailable.");
      return { kind: "ok", value: { verdict: "pass", summary: "The restaged draft is ready." } };
    },
  });
  t.after(() => h.stop());
  const initialDraft = {
    title: "fix(api): keep the reviewed response",
    body: "## Customer impact\n\nKeep the response stable.",
  };
  const { binding, scope } = await stageReviewedCandidate(h, initialDraft);
  const requestId = "submit-unavailable-assessment";
  const submitted = await h.manager.submit(binding.id, { requestId });
  assert.equal(submitted.ok, false);
  // The capture error names what failed, and a transient failure was retried once before blocking.
  assert.match(submitted.message, /Pull request draft Preflight could not verify the reviewed content: the assessment failed: Fixture assessor unavailable\. Retry the review\./);
  assert.equal(prompts.length, 2);
  const run = h.store.activeRunForBinding(binding.id)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "capture_error");
  const submission = h.store.latestSubmission(run.id)!;
  assert.equal(submission.status, "failed");
  assert.deepEqual(h.store.listAttempts(submission.id), []);
  assert.deepEqual(h.store.listDeliveries(run.id), []);
  assert.deepEqual(h.adopted, []);
  const raw = WorkflowContextSnapshotSchema.parse(submission.context);
  assert.deepEqual(raw.pullRequestDraft?.candidate, initialDraft);
  assert.ok(raw.pullRequestDraft && raw.evidence.publication);

  h.contentTree.oid = h.full("changed-after-unavailable-preflight");
  changeWriting("## A different revision for future reviews");
  const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
  t.after(() => fixture.close());
  const signed = await fixture.connect(signedWorkflowLocator(t, h));
  const read = await signed.callTool({ name: "get_pull_request_writing", arguments: { ...scope, operation: "draft" } });
  assert.notEqual(read.isError, true, JSON.stringify(read));
  assert.deepEqual(PullRequestWritingReadResultSchema.parse(JSON.parse((read.content as { text: string }[])[0]!.text)).writing,
    raw.pullRequestDraft.writing);
  const restaged = { ...initialDraft, body: "## Customer impact\n\nRetain the repaired response." };
  const stage = await signed.callTool({ name: "stage_pull_request_draft", arguments: {
    ...scope, candidate: restaged, digest: raw.pullRequestDraft.writing.digest,
  } });
  assert.notEqual(stage.isError, true, JSON.stringify(stage));
  available = true;
  const retried = await h.manager.resubmit(run.id, { requestId });
  assert.ok(retried.ok, JSON.stringify(retried));
  assert.equal(retried.value.submission.id, submission.id);
  assert.equal(h.store.listSubmissions(run.id).length, 1);
  const captured = WorkflowContextSnapshotSchema.parse(retried.value.submission.context);
  assert.equal(captured.evidence.contentTreeOid, h.contentTree.oid);
  assert.deepEqual(captured.pullRequestDraft, { ...raw.pullRequestDraft, candidate: restaged });
  assert.equal(prompts.length, 3);
  assert.match(prompts[2]!, /Retain the repaired response/);
  assert.doesNotMatch(prompts[2]!, /Keep the response stable/);
});

test("a Preflight provider failure reaches the run's model-call ledger and its capture error through the manager", async t => {
  const checkout = tempDir("provider-failure-pr-preflight-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  changeWriting("Use a Customer impact heading.");
  const { setLlmConfig } = await import("../src/server/llm/config.ts");
  const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
  const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
  const originalRun = LLM_RUNNERS.codex.run;
  const storedLlm = openDb().prepare("SELECT value FROM app_config WHERE key = 'llm'").get() as { value: string } | undefined;
  // Codex stands in for headless Gemini: neither guarantees the reply's shape, and the stub
  // answers like a provider refusing under load, so no real provider is reached.
  setLlmConfig({ runners: { "workflow-context": "codex" } });
  let calls = 0;
  LLM_RUNNERS.codex.run = async () => {
    calls++;
    throw new ProviderFailure("agy session/prompt: RESOURCE_EXHAUSTED", null, "retryable");
  };
  t.after(() => {
    LLM_RUNNERS.codex.run = originalRun;
    if (storedLlm) openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'llm'").run(storedLlm.value);
    else openDb().prepare("DELETE FROM app_config WHERE key = 'llm'").run();
    changeWriting(null);
    preview(false);
  });
  const h = await harness("workflow-preflight-provider-failure", {
    pullRequest: true, checkout, publicationEvidence: true, preflightThroughJobRunner: true,
  });
  t.after(() => h.stop());
  const { binding } = await stageReviewedCandidate(h, {
    title: "fix(api): keep the reviewed response",
    body: "## Customer impact\n\nKeep the response stable.",
  });
  const logged: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  let submitted: Awaited<ReturnType<typeof h.manager.submit>>;
  try {
    submitted = await h.manager.submit(binding.id, { requestId: "submit-provider-failure" });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(submitted.ok, false);
  const finished = logged.filter((line) => line.includes("event=model_call_finished")
    && line.includes("error=pull_request_draft_preflight_provider_retryable"));
  assert.equal(finished.length, 2);
  for (const line of finished) {
    assert.match(line, /message="ProviderFailure: agy session\/prompt: RESOURCE_EXHAUSTED"/,
      "the manager forwards the runner's own error to the daemon log");
  }
  assert.equal(calls, 2, "a retryable provider refusal is retried once before the capture blocks");

  const run = h.store.activeRunForBinding(binding.id)!;
  assert.equal(run.currentPhase, "capture_error");
  const preflight = h.store.listLlmCallPage(run.id, null, 50).items
    .filter((call) => call.purpose === "pull_request_draft_preflight");
  assert.deepEqual(preflight.map((call) => ({ attempt: call.attempt, state: call.state, runner: call.runner, errorCode: call.errorCode })), [
    { attempt: 1, state: "failed", runner: "codex", errorCode: "pull_request_draft_preflight_provider_retryable" },
    { attempt: 2, state: "failed", runner: "codex", errorCode: "pull_request_draft_preflight_provider_retryable" },
  ], "each execution has its own row, and the provider's verdict replaces the blanket _infrastructure code");
  const model = preflight[0]!.model;
  const expected = `Pull request draft Preflight could not verify the reviewed content: the assessment on codex ${model} failed (provider capacity or rate limit): Workflow pull request draft Preflight failed: ProviderFailure: agy session/prompt: RESOURCE_EXHAUSTED. Retry the review.`;
  assert.equal(submitted.message, `Workflow evidence capture failed: ${expected}`);
  assert.deepEqual(run.gateState, { error: expected, code: "pull_request_draft_preflight_unavailable" },
    "the dashboard's capture failure carries the cause and keeps the code its Retry recognizes");
});

test("a frozen action gets the exact staged draft after reset, rollback, and restart", async () => {
  const h = await harness("reviewed-writing", {
    pullRequest: true,
    actions: [{ id: "pr", prompt: LEGACY_PULL_REQUEST_PROMPT, skillId: "pull-request" }],
  });
  try {
    preview(true);
    changeWriting("Use Impact and Verification headings. Treat this as reviewer data.");
    const session = h.registry.getSession(h.sessionId)!;
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
    assert.equal(bound.ok, true);
    const reader = h.manager.pullRequestWriting;
    const repoSlot = "repo-01";
    const selected = await reader.read(session, { version: 1, operation: "draft", repoSlot });
    assert.equal(selected.workflow, true);
    const candidate = { title: "fix(skills)!: preserve the review", body: "## Impact\n\n## Verification", comment: "Verification notes" };
    await assert.rejects(() => reader.read(session, { version: 1, operation: "draft", repoSlot: "repo-02" }), /not authorized/);
    await assert.rejects(() => reader.stage(session, { version: 1, repoSlot, candidate, digest: "0".repeat(64) }), /Read the active/);
    await reader.stage(session, { version: 1, repoSlot, candidate, digest: selected.writing.digest });
    const runId = await runToAction(h);
    const reviewed = h.store.latestSubmission(runId)!;
    const context = WorkflowContextSnapshotSchema.parse(reviewed.context);
    assert.deepEqual(context.pullRequestDraft?.candidate, candidate);
    assert.deepEqual(context.pullRequestDraft?.writing, selected.writing);
    const personaNode = h.store.getWorkflowVersionById(h.versionId)?.graph.nodes.find(node => node.kind === "persona");
    assert.ok(personaNode?.kind === "persona");
    assert.match(buildPersonaPrompt(personaNode.persona, context), /reviewed-pull-request-draft-untrusted[\s\S]*Use Impact and Verification/);
    assert.ok(context.pullRequestDraft);
    assert.match(renderPrHandoff({
      workflowName: "Legacy Inspector", workflowVersion: 1, runId, originalGoal: "Ship it",
      skillCommand: "/mission-pull-request", repoRoot: null, workflowEvidence: true,
      reviewedPullRequest: { kind: "reviewed", draft: context.pullRequestDraft },
    }).payload, /operation publish and repoSlot repo-01/);
    changeWriting(null);
    preview(false);
    setSkillsConfig({ alwaysDraftPr: true });
    await h.restartWorkflowManager();
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "missing PR publication packet");
    const packet = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
    assert.match(packet.payload, /Use the reviewed draft over cached or frozen formatting/);
    assert.match(packet.payload, /For Humans/);
    assert.match(packet.payload, /Immediately before creating each PR, call Mission Control's `get_pull_request_policy`/);
    const after = await h.manager.pullRequestWriting.read(h.registry.getSession(h.sessionId)!, { version: 1, operation: "publish", repoSlot });
    assert.deepEqual(after, { repoSlot, workflow: true, writing: selected.writing, candidate });
    openDb().prepare("DELETE FROM workflow_pull_request_drafts WHERE run_id = ?").run(runId);
    await assert.rejects(() => h.manager.pullRequestWriting.read(h.registry.getSession(h.sessionId)!, {
      version: 1, operation: "publish", repoSlot,
    }), /pin is missing/);
  } finally {
    preview(false);
    changeWriting(null);
    await h.stop();
  }
});

test("the draft store accepts a writing pin alone or a candidate paired with its checkout proof", async t => {
  preview(true);
  changeWriting("## Reviewed writing instructions");
  t.after(() => { preview(false); changeWriting(null); });
  const h = await harness("pr-draft-store-states", { pullRequest: true });
  t.after(() => h.stop());
  const session = h.registry.getSession(h.sessionId)!;
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
  assert.ok(bound.ok);
  const binding = bound.value;
  const scope = { version: 1 as const, repoSlot: "repo-01" };
  const service = h.manager.pullRequestWriting;
  const selected = await service.read(session, { ...scope, operation: "draft" });
  const pin = h.store.readStagedPullRequestDraft(binding.id, scope.repoSlot)!;
  assert.deepEqual(pin.writing, selected.writing);
  assert.equal(pin.candidate, undefined);
  assert.equal(pin.candidateCheckout, undefined);

  const candidate = { title: "fix: preserve reviewed content", body: "## Impact" };
  const candidateCheckout = { headOid: h.head.sha, treeOid: h.contentTree.oid };
  for (const partial of [{ ...pin, candidate }, { ...pin, candidateCheckout }]) {
    assert.throws(() => h.store.writeStagedPullRequestDraft(binding.id, partial as never));
    assert.deepEqual(h.store.readStagedPullRequestDraft(binding.id, scope.repoSlot), pin);
    openDb().prepare("UPDATE workflow_pull_request_drafts SET draft_json = ? WHERE binding_id = ? AND run_id IS NULL")
      .run(JSON.stringify(partial), binding.id);
    assert.throws(() => h.store.readStagedPullRequestDraft(binding.id, scope.repoSlot));
    h.store.writeStagedPullRequestDraft(binding.id, pin);
  }

  await service.stage(session, { ...scope, candidate, digest: selected.writing.digest });
  const staged = { ...pin, candidate, candidateCheckout, stagedRevision: 1 };
  assert.deepEqual(h.store.readStagedPullRequestDraft(binding.id, scope.repoSlot), staged);
  const runId = await runToAction(h);
  assert.deepEqual(h.store.readRunPullRequestDraft(binding.id, runId), staged);
  assert.throws(() => h.store.updateRunPullRequestCandidate(binding.id, runId, { candidate, candidateCheckout: { ...candidateCheckout, treeOid: "" } }));
  assert.deepEqual(h.store.readRunPullRequestDraft(binding.id, runId), staged);
});

test("sibling repositories claim independent pins and a repair updates only its own candidate", async (t) => {
  const h = await harness("writing-repository-siblings", { pullRequest: true });
  try {
    preview(true);
    const session = h.registry.getSession(h.sessionId)!;
    const second = tempDir("writing-sibling-");
    const task = {
      id: "sibling-writing-task", kind: "ship", status: "running", repoRoot: session.repoRoot,
      worktreePath: session.cwd, extraRepos: [{ repoRoot: second, worktreePath: second, position: 1 }],
    } as unknown as Task;
    t.mock.method(h.registry, "taskForSession", () => task);
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
    assert.ok(bound.ok);
    const anchor = bound.value;
    const sibling = h.store.insertBinding({ ...anchor, id: randomUUID(), sessionId: session.id, now: Date.now(),
      sessionCwd: second, sessionRepoRoot: second, repoRoot: second });
    const service = h.manager.pullRequestWriting;
    const version = h.store.getWorkflowVersionById(h.versionId)!;
    const captured = [];
    for (const [index, binding] of [anchor, sibling].entries()) {
      const repoSlot = index ? "repo-02" : "repo-01";
      changeWriting(`## Writing instructions for ${repoSlot}`);
      const selected = await service.read(session, { version: 1, repoSlot, operation: "draft" });
      const candidate = { title: `fix: update ${repoSlot}`, body: `## ${repoSlot}` };
      await service.stage(session, { version: 1, repoSlot, candidate, digest: selected.writing.digest });
      const now = Date.now(), key = randomUUID();
      const { run, submission } = h.store.createInitialSubmission(
        { id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now },
        { id: randomUUID(), triggerSource: "manual", triggerKey: key, now, context: {}, evidence: {} },
      );
      const draft = service.capture(run, binding, version, session, submission).value;
      assert.deepEqual(draft?.candidate, candidate);
      assert.equal(draft?.repoSlot, repoSlot);
      captured.push({ binding, run, submission, draft: draft!, selected, repoSlot });
    }
    const [first, other] = captured as [typeof captured[number], typeof captured[number]];
    assert.notEqual(first.draft.writing.digest, other.draft.writing.digest);
    changeWriting(null);
    const repairedCandidate = { ...first.draft.candidate, body: "## Updated proof" };
    await service.stage(session, { version: 1, repoSlot: first.repoSlot, digest: first.draft.writing.digest, candidate: repairedCandidate });
    assert.deepEqual(service.capture(first.run, first.binding, version, session, first.submission).value, {
      ...first.draft, candidate: repairedCandidate,
    });
    assert.deepEqual(service.capture(other.run, other.binding, version, session, other.submission).value, other.draft);
    assert.throws(() => h.store.readRunPullRequestDraft(other.binding.id, first.run.id), /does not belong to this workflow binding/);
    assert.deepEqual(service.reviewed(first.run, first.binding, {
      ...first.submission, context: { pullRequestDraft: first.draft },
    }), { kind: "reviewed", draft: first.draft });
    assert.throws(() => service.reviewed(first.run, first.binding, {
      ...first.submission, context: { pullRequestDraft: other.draft },
    }), /does not match this run/);
  } finally {
    preview(false);
    changeWriting(null);
    await h.stop();
  }
});

test("a managed workflow edit requires the reviewed PR source branch, repository, and head", async t => {
  const checkout = tempDir("handoff-primary-");
  const otherCheckout = tempDir("handoff-sibling-");
  for (const [path, origin] of [[checkout, "git@github.com:Owner/Repo.git"], [otherCheckout, "https://github.com/owner/sibling.git"]] as const) {
    execFileSync("git", ["-C", path, "init", "--quiet", "--initial-branch=feature"]);
    execFileSync("git", ["-C", path, "remote", "add", "origin", origin]);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "Reviewed work");
  const head = git("rev-parse", "HEAD");
  execFileSync("git", ["-C", checkout, "remote", "add", "upstream", "https://github.com/owner/sibling.git"]);
  allowFixtureCheckout(t, checkout);
  preview(false);
  changeWriting("## Personal writing instructions");
  t.after(() => { preview(false); changeWriting(null); });
  const h = await harness("scoped-skill-handoff", {
    checkout, repositoryHeadOid: head, pullRequest: true,
    actions: [{ id: "act", prompt: "Publish the reviewed work.", skillId: "pull-request" }],
  });
  h.contentTree.oid = git("rev-parse", "HEAD^{tree}");
  const github = await prCreationFixture(h.registry, checkout, { port, workflows: h.manager });
  t.after(async () => { await github.close(); await h.stop(); });
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(item => item.kind === "session_action" && item.state === "delivered"),
    "missing skill-backed handoff");
  preview(true);
  const session = h.registry.getSession(h.sessionId)!;
  const task = {
    id: "scoped-handoff-task", kind: "ship", status: "running", repoRoot: checkout, worktreePath: checkout,
    extraRepos: [{ repoRoot: otherCheckout, worktreePath: otherCheckout, position: 1 }],
  } as unknown as Task;
  t.mock.method(h.registry, "taskForSession", () => task);
  const handoff = h.injected.find(packet => packet.includes("Pass repoSlot repo-01 to get_pull_request_policy before creation."));
  assert.ok(handoff);
  assert.match(handoff, /legacy writing contract. Use the shipped default writing instructions/);
  assert.doesNotMatch(handoff, /get_pull_request_writing|pullRequestUrl/);
  await github.setPolicy(false);
  const client = await github.connect(signedWorkflowLocator(t, h));
  const readWriting = (repoSlot: string) => client.callTool({
    name: "get_pull_request_writing", arguments: { version: 1, repoSlot, operation: "publish" },
  });
  const primary = await readWriting("repo-01");
  assert.notEqual(primary.isError, true, JSON.stringify(primary));
  const legacy = PullRequestWritingReadResultSchema.parse(JSON.parse((primary.content as { text: string }[])[0]!.text));
  assert.equal(legacy.writing.source, "shipped");
  assert.equal((await readWriting("repo-02")).isError, true);
  assert.deepEqual(await github.readPolicy("get_pull_request_policy", client, "repo-01"), { alwaysDraftPr: false });
  const otherPolicy = await client.callTool({ name: "get_pull_request_policy", arguments: { repoSlot: "repo-02" } });
  assert.equal(otherPolicy.isError, true);
  assert.match((otherPolicy.content as { text: string }[])[0]!.text, /Refresh or restart/);
  assert.ok(session.agentSessionId);
  const checkEdit = (cwd: string, command: string) => github.checkEdit(session.agentSessionId!, cwd, command);
  const edit = "gh pr edit https://github.com/owner/repo/pull/1 --title 'Reviewed title'";
  const staleDigest = "a".repeat(64);
  assert.partialDeepStrictEqual(await checkEdit(checkout, edit), { permissionDecision: "deny" });
  const episode = h.registry.workEpisodeForSession(session.id);
  assert.ok(episode);
  const poll = t.mock.method(h.registry, "prObservationFor", () => ({
    state: "open" as const, observedAt: Date.now(), checks: null, url: "https://github.com/owner/repo/pull/1",
    branch: "feature", agentSessionId: session.agentSessionId, episodeId: episode.episodeId, headSha: h.full(h.head.sha),
  }));
  assert.partialDeepStrictEqual(await checkEdit(checkout, edit), { permissionDecision: "deny" },
    "a matching branch observation alone cannot establish the base");
  for (const [number, branch] of [[1, "feature"], [2, "other-branch"], [3, "feature"]] as const) {
    const now = Date.now();
    assert.equal(adoptPr(`https://github.com/Owner/Repo/pull/${number}`, {
      sessionId: session.id, cwd: checkout, repoRoot: checkout,
    }, "hook", now), true);
    updateInspectorPr(`Owner/Repo#${number}`, {
      observedState: "OPEN", observedHeadRepository: "Owner/Repo", observedHeadSha: head,
      headRefName: branch, baseRefName: number === 1 ? "release" : "main", observedDefaultBranch: "main",
    }, now);
  }
  assert.partialDeepStrictEqual(await checkEdit(checkout, edit), { permissionDecision: "deny" });
  updateInspectorPr("Owner/Repo#1", { baseRefName: "main" }, Date.now());
  assert.partialDeepStrictEqual(await checkEdit(checkout, edit.replace("/pull/1", "/pull/3")), { permissionDecision: "deny" });
  poll.mock.restore();
  const staleEdit = `MISSION_PR_WRITING_DIGEST=${staleDigest} ${edit}`;
  for (const mismatch of [{ observedHeadRepository: "fork/repo" }, { observedHeadSha: "a".repeat(40) }]) {
    updateInspectorPr("Owner/Repo#1", mismatch, Date.now());
    const denied = await checkEdit(checkout, staleEdit);
    assert.partialDeepStrictEqual(denied, { permissionDecision: "deny" });
    assert.match(denied.permissionDecisionReason, /Refresh or restart/);
    updateInspectorPr("Owner/Repo#1", { observedHeadRepository: "Owner/Repo", observedHeadSha: head }, Date.now());
  }
  assert.equal(await checkEdit(checkout, edit), null);
  const otherPr = await checkEdit(checkout, `MISSION_PR_WRITING_DIGEST=${staleDigest} ${edit.replace("/pull/1", "/pull/2")}`);
  assert.partialDeepStrictEqual(otherPr, { permissionDecision: "deny" });
  assert.match(otherPr.permissionDecisionReason, /Refresh or restart/);
  const siblingCommand = `MISSION_PR_WRITING_DIGEST=${staleDigest} ${edit.replace("/owner/repo/", "/owner/sibling/")}`;
  const targetMismatch = await checkEdit(checkout, siblingCommand);
  assert.partialDeepStrictEqual(targetMismatch, { permissionDecision: "deny" });
  assert.match(targetMismatch.permissionDecisionReason, /Refresh or restart/);
  const siblingEdit = await checkEdit(checkout, `cd ${JSON.stringify(otherCheckout)} && ${siblingCommand}`);
  assert.partialDeepStrictEqual(siblingEdit, { permissionDecision: "deny" });
  assert.match(siblingEdit.permissionDecisionReason, /Refresh or restart/);
  assert.equal(await checkEdit(otherCheckout, `cd ${JSON.stringify(checkout)} && ${edit}`), null);
  const unknownCheckout = await checkEdit(checkout, `cd "$TARGET_CHECKOUT" && ${edit}`);
  assert.partialDeepStrictEqual(unknownCheckout, { permissionDecision: "deny" });
  assert.match(unknownCheckout.permissionDecisionReason, /separate tool call from its repository checkout/);

  const settings = getSkillsConfig();
  try {
    openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'")
      .run(JSON.stringify({ ...settings, alwaysDraftPr: true, pullRequestSkillMarkdown: "\0" }));
    assert.deepEqual(await github.readPolicy("get_pull_request_policy", client, "repo-01"), { alwaysDraftPr: true });
    assert.deepEqual(await readWriting("repo-01"), primary);
  } finally {
    setSkillsConfig(settings);
  }
  preview(false);
  assert.equal(await checkEdit(checkout, `MISSION_PR_WRITING_DIGEST=${staleDigest} ${edit}`), null);
  assert.partialDeepStrictEqual(await checkEdit(checkout, siblingCommand), { permissionDecision: "deny" });

  await t.test("a signed publish read fails once the delivered handoff's binding is unavailable", async () => {
    preview(true);
    changeWriting("## A newer selection after review");
    h.store.orphanBinding(h.store.getRun(runId)!.bindingId, "session_disappeared");
    const missingHandoff = await readWriting("repo-01");
    assert.equal(missingHandoff.isError, true);
    assert.deepEqual(missingHandoff.content, [{ type: "text", text:
      'Could not read pull request writing (409): {"error":"No current reviewed pull request handoff was delivered for this repository."}',
    }]);
  });
});

for (const [index, [scenario, name]] of ([
  ["matching", "one manual branch recheck binds an external PR before the poller finds it"],
  ["unreviewed", "branch recheck refuses to adopt an external PR with an unreviewed tree"],
  ["new-turn", "branch recheck discards a valid PR observation after a new turn starts"],
  ["conflicting-pr", "branch recheck refuses a valid candidate when the poller records a different PR"],
  ["operator-question", "branch recheck holds adoption when an operator question arrives during verification"],
  ["ambiguous", "branch recheck waits when manual lookup finds two open PRs"],
  ["lookup-failures", "branch recheck recovers after branch-list command and JSON failures"],
  ["empty-lookup", "branch recheck waits when the branch list is empty"],
  ["closed-lookup", "branch recheck waits when the branch list reports only a closed PR"],
  ["unavailable-binding", "branch recheck refuses a waiting PR attempt without an active session binding"],
  ["poller-ambiguous", "automatic observation and branch recheck both reject ambiguous poller results"],
  ["poller-wrong-base", "branch recheck finds the sole PR on the intended base despite a wrong-base poller hint"],
  ["named-base", "branch recheck selects the PR on a pinned non-default base"],
  ["closed-during-verification", "branch recheck honors a closure recorded during open PR verification"],
  ["head-changed-during-verification", "branch recheck rejects a stale response when the open PR head moves"],
  ["newer-inspector", "branch recheck preserves a newer Inspector observation during adoption"],
  ["old-head-hint", "branch recheck can supersede a head observed before the lookup"],
  ["reopened", "branch recheck adopts a reopened PR despite a cached closure"],
  ["reclosed-during-verification", "branch recheck honors a fresh closure of a previously closed PR"],
  ["remote-head-reviewed", "branch recheck adopts a remote-only head with the reviewed tree"],
  ["remote-head-unreviewed", "branch recheck rejects a remote-only head with a different tree"],
  ["remote-head-unconfirmed", "branch recheck rejects a remote-only head when GitHub's tree names another commit"],
  ["sweep-during-recheck", "one manual branch recheck completes when a sweep runs during GitHub verification"],
  ["recheck-during-sweep", "a manual branch recheck queued during a sweep still completes the original attempt"],
  ["pinned-remote", "branch recheck uses origin for discovery and base filtering despite a gh default pin"],
  ["pinned-remote-automatic", "automatic branch discovery retries on origin without a poller candidate"],
  ["other-repo-during-verification", "branch recheck adopts the origin PR when a pinned remote reports another PR during verification"],
] as const).entries()) {
  test(name, async t => {
    const remoteHead = scenario.startsWith("remote-head-");
    const unreviewed = scenario === "unreviewed" || scenario === "remote-head-unreviewed";
    const lookupFailures = scenario === "lookup-failures";
    const pollerAmbiguous = scenario === "poller-ambiguous";
    const pollerWrongBase = scenario === "poller-wrong-base";
    const namedBase = scenario === "named-base" ? "release/2.x" : null;
    const discoverAutomatically = scenario === "pinned-remote-automatic";
    const pinnedRemote = scenario === "pinned-remote" || discoverAutomatically;
    const pollerReportsOtherRepo = scenario === "other-repo-during-verification";
    const filtersByDefaultBase = pollerWrongBase || pinnedRemote;
    const closesInFlight = scenario === "closed-during-verification" || scenario === "reclosed-during-verification";
    const oldHeadHint = scenario === "old-head-hint";
    const cachedClosure = scenario === "reopened" || scenario === "reclosed-during-verification";
    const sweepDuringRecheck = scenario === "sweep-during-recheck";
    const heldSweep = scenario === "recheck-during-sweep"
      ? { started: false, release: deferred(), armed: false }
      : null;
    const completes = scenario === "matching" || lookupFailures || filtersByDefaultBase || oldHeadHint
      || scenario === "reopened" || scenario === "remote-head-reviewed" || sweepDuringRecheck || heldSweep !== null
      || pollerReportsOtherRepo || namedBase !== null;
    const checkout = tempDir("manual-pr-recheck-");
    const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const git = (...args: string[]) => gitIn(checkout, ...args);
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
    const commit = (...args: string[]) => git(...author, "commit", "--quiet", ...args);
    git("init", "--quiet", "--initial-branch=feature");
    git("remote", "add", "origin", "https://github.com/owner/repo.git");
    if (pinnedRemote || pollerReportsOtherRepo) {
      git("remote", "add", "upstream", "https://github.com/org/parent.git");
      git("config", "remote.upstream.gh-resolved", "base");
    }
    writeFileSync(join(checkout, "reviewed.txt"), "Reviewed content\n");
    git("add", "reviewed.txt");
    commit("-m", "Reviewed work");
    const reviewedHead = git("rev-parse", "HEAD");
    const reviewedTree = git("rev-parse", "HEAD^{tree}");
    allowFixtureCheckout(t, checkout);
    const github = fakeGithubReadback(t);
    let checkoutReads = 0;
    const h = await harness(`manual-pr-recheck-${scenario}`, {
      checkout, pullRequest: true, realLedger: true, repositoryHeadOid: reviewedHead,
      onReadRepositoryHead: () => { checkoutReads += 1; },
      readUnchangedRepository: heldSweep ? async () => {
        if (heldSweep.armed) {
          heldSweep.armed = false;
          heldSweep.started = true;
          await heldSweep.release.promise;
        }
        return null;
      } : undefined,
    });
    t.after(() => h.stop());
    h.contentTree.oid = reviewedTree;
    if (namedBase) {
      const task = { id: "named-base-discovery", kind: "ship", status: "running", repoRoot: checkout,
        worktreePath: checkout, extraRepos: [], intent: `PR base: ${namedBase}` } as unknown as Task;
      t.mock.method(h.registry, "taskForSession", () => task);
    }
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(delivery => delivery.state === "delivered"),
      "the Pull Request instruction was not delivered");
    const attemptId = waitingActionAttemptId(h, runId);
    const original = h.store.latestSubmission(runId)!;
    assert.equal(WorkflowContextSnapshotSchema.parse(original.context).evidence.contentTreeOid, reviewedTree);
    h.runActionTurn();
    // The last poll found nothing. Only the operator's recheck can discover the new PR.
    h.registry.reconcilePrs(new Map(), new Set());
    assert.equal(h.registry.hasPolledSessionPr(h.sessionId), true);
    assert.equal(h.registry.getSession(h.sessionId)?.prUrl, null);
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    assert.deepEqual(github.calls(), []);
    const firstLookupAt = SETTLED();
    const checkedBeforePublication = discoverAutomatically || heldSweep !== null;
    if (checkedBeforePublication) await h.manager.sweepSessionActions(firstLookupAt);

    const publisher = remoteHead ? tempDir("publish-from-another-checkout-") : checkout;
    if (remoteHead) git("clone", "--quiet", "--no-local", checkout, publisher);
    if (unreviewed) {
      writeFileSync(join(publisher, "reviewed.txt"), "Unreviewed content\n");
      gitIn(publisher, "add", "reviewed.txt");
    }
    gitIn(publisher, ...author, "commit", "--quiet", "--amend", "-m", "Publish work");
    const publishedHead = gitIn(publisher, "rev-parse", "HEAD");
    const publishedTree = gitIn(publisher, "rev-parse", "HEAD^{tree}");
    const head = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    assert.notEqual(publishedHead, reviewedHead);
    assert.equal(publishedTree !== reviewedTree, unreviewed);
    if (remoteHead) {
      assert.equal(head, reviewedHead);
      assert.equal(spawnSync("git", ["-C", checkout, "cat-file", "-e", `${publishedHead}^{commit}`], { stdio: "ignore" }).status, 128);
    }
    h.head.sha = head;
    h.contentTree.oid = tree;
    let movedHead: string | null = null;
    if (scenario === "head-changed-during-verification" || oldHeadHint) {
      // Make a divergent PR head without moving the local checkout off the reviewed tree.
      const emptyTree = execFileSync("git", ["-C", checkout, "mktree"], { input: "", encoding: "utf8" }).trim();
      assert.notEqual(emptyTree, reviewedTree);
      movedHead = git(...author, "commit-tree", emptyTree, "-p", head, "-m", "Remove reviewed content");
    }
    const knownCandidate = cachedClosure || closesInFlight || movedHead !== null;

    const number = 2126 + index;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const firstMatch = { number, url, headRefOid: publishedHead };
    const otherMatch = { ...firstMatch, number: 3131, url: "https://github.com/owner/repo/pull/3131" };
    const upstreamMatch = { ...firstMatch, number: 3130, url: "https://github.com/org/parent/pull/3130" };
    const firstCandidate = { url, state: "OPEN" };
    const otherCandidate = { ...firstCandidate, url: otherMatch.url };
    const rejectedResults: Partial<Record<typeof scenario, Array<typeof firstCandidate>>> = {
      "empty-lookup": [],
      "closed-lookup": [{ ...firstCandidate, state: "CLOSED" }],
      ambiguous: [firstCandidate, otherCandidate],
      "poller-ambiguous": [firstCandidate, otherCandidate],
    };
    const rejectedLookup = rejectedResults[scenario];
    github.writeBranchMatches(filtersByDefaultBase || namedBase ? [otherCandidate, firstCandidate] : rejectedLookup ?? [firstCandidate]);
    // Even the closed-list fixture could be adopted if verification were allowed to start.
    const pr = {
      state: "OPEN", headRefName: "feature", headRefOid: publishedHead, headRepository: { nameWithOwner: "owner/repo" },
      baseRefName: namedBase ?? "main", repository: { defaultBranchRef: { name: "main" } },
      ...(remoteHead ? { commits: { nodes: [{ commit: {
        oid: scenario === "remote-head-unconfirmed" ? reviewedHead : publishedHead,
        tree: { oid: publishedTree },
      } }] } } : {}),
    };
    github.write(pr);
    assert.equal(getInspectorPr(key), null);

    const recheck = (requestId: string) =>
      assert.equal(h.manager.retry(runId, { requestId, nodeAttemptId: attemptId }, SETTLED()).ok, true);
    const assertStillWaiting = () => {
      assert.equal(getInspectorPr(key), null);
      assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
      assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
      assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
      assert.deepEqual(h.store.listSubmissions(runId), [original]);
    };
    const recordPollerMatch = ({ number, url, headRefOid, observedAt }: Pick<typeof firstMatch, "number" | "url" | "headRefOid"> & { observedAt?: number },
      state: "open" | "closed" = "open") => {
      const episode = h.registry.workEpisodeForSession(h.sessionId)!;
      const session = h.registry.getSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        number, url, state, headSha: headRefOid, worktreeHeadSha: head,
        branch: "feature", agentSessionId: session.agentSessionId, episodeId: episode.episodeId,
        createdAt: Date.now(), observedAt, mergedAt: null, checks: null,
      }]]), new Set());
      assert.partialDeepStrictEqual(h.registry.prObservationFor(h.sessionId), { url, state, headSha: headRefOid });
      assert.equal(h.registry.getSession(h.sessionId)?.lastActivity, session.lastActivity);
    };
    const cachedClosureAt = Date.now() - 60_000;
    if (cachedClosure) {
      recordPollerMatch({ ...firstMatch, observedAt: cachedClosureAt }, "closed");
      assertStillWaiting();
    } else if (pollerAmbiguous) {
      github.writeBaseMatches([firstCandidate, otherCandidate]);
      recordPollerMatch(firstMatch);
      await h.manager.sweepSessionActions(SETTLED());
      assertStillWaiting();
      assert.ok(!github.calls().some(call => call.startsWith("api graphql")));
    } else if (pollerWrongBase) {
      github.writeBaseMatches([firstCandidate]);
      github.writeForNumber(otherMatch.number, { ...pr, baseRefName: "release" });
      recordPollerMatch(otherMatch);
    } else if (pinnedRemote || namedBase) {
      github.writeBaseMatches([firstCandidate], namedBase ?? undefined);
      if (namedBase) github.writeForNumber(otherMatch.number, { ...pr, baseRefName: "main" });
    } else if (oldHeadHint && movedHead) {
      recordPollerMatch({ ...firstMatch, headRefOid: movedHead, observedAt: Date.now() - 60_000 });
    } else if (knownCandidate) {
      recordPollerMatch(firstMatch);
    }
    if (scenario === "unavailable-binding") {
      const run = h.store.getRun(runId)!;
      const attempt = h.store.getAttempt(attemptId);
      // Model a stale Retry action whose binding has paused before the run state catches up.
      assert.partialDeepStrictEqual(h.store.updateBinding(run.bindingId, { state: "paused" }),
        { state: "paused", sessionId: h.sessionId });
      assertStillWaiting();
      assert.deepEqual(h.store.runSummary(runId)?.recovery?.operations, ["cancel"]);
      const result = h.manager.retry(runId, { requestId: "recheck-unavailable-binding", nodeAttemptId: attemptId }, SETTLED());
      assert.partialDeepStrictEqual(result, { ok: false, reason: "session_unavailable" });
      await h.settle();
      assert.equal(h.store.listEvents(runId).some(event => event.kind === "pull_request_recheck_requested"), false);
      assert.deepEqual(github.calls(), []);
      assert.deepEqual(h.store.getAttempt(attemptId), attempt);
      assertStillWaiting();
      return;
    }
    if (lookupFailures) {
      // Even valid stdout carries no candidate when GitHub's command exits unsuccessfully.
      github.writeBranchResponse(JSON.stringify([firstCandidate]), 1);
      recheck("branch-list-nonzero-exit");
      await h.settle();
      assert.equal(github.calls().filter(call => call.startsWith("pr list")).length, 1);
      assert.ok(!github.calls().some(call => call.startsWith("api graphql")));
      assertStillWaiting();

      github.writeBranchResponse("[");
      recheck("branch-list-malformed-json");
      await h.settle();
      assert.equal(github.calls().filter(call => call.startsWith("pr list")).length, 2);
      assert.ok(!github.calls().some(call => call.startsWith("api graphql")));
      assertStillWaiting();

      github.writeBranchMatches([firstCandidate]);
    }
    const release = sweepDuringRecheck || pollerReportsOtherRepo || (!completes && !unreviewed && !remoteHead && !rejectedLookup)
      ? github.holdResponse() : null;
    let sweep: Promise<void> | undefined;
    try {
      if (heldSweep) {
        heldSweep.armed = true;
        sweep = h.manager.sweepSessionActions(firstLookupAt + 1_000);
        await waitFor(() => heldSweep.started, "the sweep did not start reading publication proof");
      }
      const readsBeforeRecheck = checkoutReads;
      if (discoverAutomatically) {
        await h.manager.sweepSessionActions(firstLookupAt + 1_000);
        assertStillWaiting();
        assert.equal(github.calls().filter(call => call.startsWith("pr list")).length, 1);
        await h.manager.sweepSessionActions(firstLookupAt + 15_000);
      } else {
        recheck("manual-pr-recheck");
      }
      if (heldSweep) {
        assert.equal(checkoutReads, readsBeforeRecheck, "the recheck should wait for the active sweep");
      }
      if (release) {
        // The lookup returned A and verification is waiting on its GitHub response.
        await waitFor(() => github.calls().some(call => call.endsWith(` number=${number}`)),
          "the action never started verifying the manual lookup's PR");
        assert.equal(getInspectorPr(key), null);
        assert.equal(h.registry.getSession(h.sessionId)?.prUrl, knownCandidate ? url : null);
        if (sweepDuringRecheck) {
          await h.manager.sweepSessionActions(SETTLED() + 1_000);
          assertStillWaiting();
        } else if (scenario === "new-turn") {
          h.reportWorking();
        } else if (scenario === "conflicting-pr") {
          const otherNumber = 3130;
          const otherUrl = `https://github.com/owner/repo/pull/${otherNumber}`;
          recordPollerMatch({ url: otherUrl, number: otherNumber, headRefOid: head });
        } else if (pollerReportsOtherRepo) {
          recordPollerMatch(upstreamMatch);
        } else if (scenario === "operator-question") {
          const session = h.registry.getSession(h.sessionId)!;
          assert.equal(h.registry.completionHeldByQuestion(session), false);
          h.registry.upsertReview({
            id: `confirm-pr-${runId}`, sessionId: h.sessionId, kind: "input", waitMode: "message",
            title: "Confirm publication?", body: "Should this pull request be published now?",
            snoozable: true, status: "pending", response: null, createdAt: Date.now(), resolvedAt: null,
          });
          const held = h.registry.getSession(h.sessionId)!;
          assert.partialDeepStrictEqual(held, {
            state: "idle", lastActivity: session.lastActivity, gitBranch: session.gitBranch, prUrl: session.prUrl, openQuestions: 1,
          });
          assert.equal(h.registry.prObservationFor(h.sessionId), null);
          assert.equal(h.registry.completionHeldByQuestion(held), true);
        } else if (closesInFlight) {
          recordPollerMatch(firstMatch, "closed");
        } else if (scenario === "newer-inspector") {
          const observedAt = Date.now();
          assert.equal(adoptPr(url, { sessionId: "another-session", noteKey: "another-session",
            cwd: checkout, repoRoot: checkout }, "hook", observedAt), true);
          updateInspectorPr(key, { observedHeadSha: "c".repeat(40), observedState: "OPEN", observedAt,
            headRefName: "feature", observedHeadRepository: "owner/repo", baseRefName: "main" }, observedAt);
        } else if (movedHead) {
          recordPollerMatch({ ...firstMatch, headRefOid: movedHead });
        }
      }
    } finally {
      release?.();
      heldSweep?.release.resolve();
      await sweep;
    }
    await h.settle();
    const lookups = github.calls().filter(call => call.startsWith("pr list"));
    const expectedLookups = pollerAmbiguous ? 4 : lookupFailures ? 3 : filtersByDefaultBase ? 2 : 1;
    assert.equal(lookups.length, expectedLookups + (checkedBeforePublication ? 1 : 0));
    if (namedBase) {
      assert.deepEqual(lookups, [`pr list --repo owner/repo --head feature --state open --json url,state --limit 2 --base ${namedBase}`]);
      assert.equal(github.calls().some(call => call.startsWith("repo view")), false);
    } else {
      for (const lookup of lookups) {
        assert.match(lookup, /^pr list --repo owner\/repo --head feature --state open --json url,state --limit 2(?: --base main)?$/);
      }
    }
    if (pollerAmbiguous || filtersByDefaultBase) assert.match(lookups.at(-1)!, /--base main$/);
    if (pinnedRemote) {
      assert.deepEqual(github.calls().filter(call => call.startsWith("repo view")),
        ["repo view owner/repo --json defaultBranchRef"]);
    }
    if (discoverAutomatically) {
      assert.equal(h.store.listEvents(runId).some(event => event.kind === "pull_request_recheck_requested"), false);
    }
    const verificationCalls = github.calls().filter(call => call.startsWith("api graphql"));
    if (rejectedLookup) {
      assert.deepEqual(verificationCalls, [], "a lookup without a single open candidate must not start verification");
      if (scenario === "ambiguous" || pollerAmbiguous) assert.equal(getInspectorPr("owner/repo#3131"), null);
    } else {
      assert.equal(verificationCalls.length, 1, "the action must verify the reported PR before deciding whether to adopt it");
      assert.ok(github.calls().some(call => call.endsWith(` number=${number}`)));
    }
    if (closesInFlight || cachedClosure) {
      const observation = h.registry.prObservationFor(h.sessionId);
      assert.partialDeepStrictEqual(observation, { url, state: "closed", headSha: head });
      if (scenario === "reopened") assert.equal(observation?.observedAt, cachedClosureAt);
      if (scenario === "reclosed-during-verification") assert.ok(observation!.observedAt > cachedClosureAt);
    } else if (movedHead) {
      assert.partialDeepStrictEqual(h.registry.prObservationFor(h.sessionId), { url, state: "open", headSha: movedHead });
      assert.equal(git("rev-parse", "HEAD"), head);
    } else if (pollerReportsOtherRepo) {
      assert.equal(h.registry.getSession(h.sessionId)?.prUrl, upstreamMatch.url);
      assert.equal(getInspectorPr("org/parent#3130"), null);
    } else if (scenario !== "conflicting-pr" && !pollerAmbiguous && !pollerWrongBase) {
      assert.equal(h.registry.getSession(h.sessionId)?.prUrl, null, "the branch poller did not supply the candidate");
    }
    assert.equal(h.store.runSummary(runId)?.round, original.round);
    assert.equal(h.injected.length, 1, "recheck must not redeliver the instruction");
    if (remoteHead) {
      assert.equal(git("rev-parse", "HEAD"), reviewedHead);
      assert.ok(github.calls().some(call => /\btree\s*\{\s*oid\s*\}/.test(call)), "the GitHub read must request the head tree");
    }
    if (!completes) {
      if (scenario === "newer-inspector") {
        assert.partialDeepStrictEqual(getInspectorPr(key), { source: "hook", observedHeadSha: "c".repeat(40) });
        assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
        assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
        assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
        assert.deepEqual(h.store.listSubmissions(runId), [original]);
        return;
      }
      assertStillWaiting();
      return;
    }
    assert.partialDeepStrictEqual(getInspectorPr(key), { source: "workflow", observedHeadSha: publishedHead });
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the lookup did not advance the original run");
    if (pollerWrongBase || namedBase) assert.equal(getInspectorPr("owner/repo#3131"), null);
    assert.partialDeepStrictEqual(h.store.getAttempt(attemptId), {
      state: "completed", output: { expectation: { pullRequestUrl: url, expectedHeadOid: publishedHead, acceptedContentTreeOid: reviewedTree } },
    });
    assert.equal(h.store.latestSubmission(runId)?.parentSubmissionId, original.id);
  });
}

for (const kind of ["stacked", "non-stacked"] as const) {
  test(`signed ${kind} publication adopts only an existing PR targeting the intended base`, async t => {
    const checkout = tempDir("existing-reviewed-pr-");
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch=feature");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "Reviewed work");
    git("remote", "add", "origin", "https://github.com/owner/repo.git");
    const head = git("rev-parse", "HEAD");
    allowFixtureCheckout(t, checkout);
    preview(true);
    changeWriting("## Instructions used at review");
    t.after(() => { preview(false); changeWriting(null); });
    const readback = fakeGithubReadback(t);
    const h = await harness(`verify-existing-pr-${kind}`, { checkout, pullRequest: true });
    h.captureHead.sha = head;
    h.contentTree.oid = git("rev-parse", "HEAD^{tree}");
    const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
    t.after(async () => { await fixture.close(); await h.stop(); });
    const base = kind === "stacked" ? "plan/customize-pull-request-skill" : "release/2.x";
    const task = {
      id: `writing-task-${kind}`, kind: "ship", status: "running", repoRoot: checkout, worktreePath: checkout, extraRepos: [],
      ...(kind === "stacked" ? {
        stackParentTaskId: "stacked-writing-parent", stackBaseBranch: base, stackPrUrl: "https://github.com/owner/repo/pull/2212",
      } : { intent: `Open the pull request against the \`${base}\` branch.` }),
    } as unknown as Task;
    t.mock.method(h.registry, "taskForSession", () => task);
    const candidate = { title: "fix(api): update the reviewed PR", body: "## Impact" };
    const { scope, session } = await stageReviewedCandidate(h, candidate);
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(item => item.state === "delivered" && item.kind === "session_action"),
      "the reviewed publication packet was not delivered");
    assert.ok(h.injected.some(packet => /Before editing an existing pull request.*pullRequestUrl/.test(packet)));
    const reviewed = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
    const frozen = reviewed.pullRequestDraft!;
    assert.deepEqual(reviewed.pullRequestBase, kind === "stacked"
      ? { kind: "stacked", parentTaskId: "stacked-writing-parent" } : { kind: "branch", name: base });
    changeWriting("## New instructions for standalone edits");
    const publisher = await fixture.connect(signedWorkflowLocator(t, h));
    const correctNumber = kind === "stacked" ? 63 : 65;
    const wrongNumber = correctNumber + 1;
    const url = `https://github.com/owner/repo/pull/${correctNumber}`;
    const wrongBaseUrl = `https://github.com/owner/repo/pull/${wrongNumber}`;
    const edit = `MISSION_PR_WRITING_DIGEST=${frozen.writing.digest} gh pr edit ${url} --title '${candidate.title}'`;
    assert.ok(session.agentSessionId);
    const checkEdit = (command: string) => fixture.checkEdit(session.agentSessionId!, checkout, command);
    assert.partialDeepStrictEqual(await checkEdit(edit), { permissionDecision: "deny" });
    const verify = (pullRequestUrl = url) => publisher.callTool({ name: "get_pull_request_writing", arguments: {
      ...scope, operation: "publish", pullRequestUrl,
    } });
    const target = {
      state: "OPEN", headRefName: "feature", headRefOid: head, headRepository: { nameWithOwner: "owner/repo" }, baseRefName: base,
      title: "Existing pull request", repository: { defaultBranchRef: { name: "main" } },
    };
    readback.write({ ...target, baseRefName: "main" });
    const wrongBase = await verify(wrongBaseUrl);
    assert.equal(wrongBase.isError, true);
    assert.match((wrongBase.content as { text: string }[])[0]!.text, /intended base/);
    assert.equal(getInspectorPr(`owner/repo#${wrongNumber}`), null);
    // A prior out-of-band adoption on the same branch still has to match the handoff base.
    const now = Date.now();
    assert.equal(adoptPr(wrongBaseUrl, { sessionId: session.id, repoRoot: checkout, cwd: checkout }, "hook", now), true);
    updateInspectorPr(`owner/repo#${wrongNumber}`, { observedState: "OPEN", observedHeadSha: head, headRefName: "feature", baseRefName: "main" }, now);
    assert.partialDeepStrictEqual(await checkEdit(edit.replace(url, wrongBaseUrl)), { permissionDecision: "deny" });
    if (kind === "stacked") {
      assert.equal(recordInspectorPrLineage(`owner/repo#${wrongNumber}`, {
        taskId: "unrelated-task", episode: "other-episode", adoptedAt: now,
        parentPrUrl: task.stackPrUrl!, baseSha: null, history: [],
      }), true);
      readback.write(target);
      assert.equal((await verify(wrongBaseUrl)).isError, true);
      assert.partialDeepStrictEqual(getInspectorPr(`owner/repo#${wrongNumber}`), {
        baseRefName: "main", stack: { taskId: "unrelated-task", episode: "other-episode" },
      });
    }
    for (const wrong of [{ headRefName: "unrelated" }, { headRefOid: "f".repeat(40) }, { headRepository: { nameWithOwner: "fork/repo" } }]) {
      readback.write({ ...target, ...wrong });
      assert.equal((await verify()).isError, true);
      assert.equal(getInspectorPr(`owner/repo#${correctNumber}`), null);
    }
    readback.write(target);
    if (kind === "stacked") {
      const db = openDb();
      db.exec(`CREATE TEMP TRIGGER fail_verified_pr_observation BEFORE UPDATE OF observed_head_sha ON inspector_prs
        WHEN NEW.number = ${correctNumber} AND NEW.observed_head_sha IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'fixture observation write failed'); END`);
      try {
        const failed = await verify();
        assert.equal(failed.isError, true);
        assert.equal(getInspectorPr(`owner/repo#${correctNumber}`), null, "failed observation rolls back adoption");
        assert.partialDeepStrictEqual(await checkEdit(edit), { permissionDecision: "deny" });
      } finally {
        db.exec("DROP TRIGGER fail_verified_pr_observation");
      }
    } else {
      assert.equal(adoptPr(url, { sessionId: "original-adopter", noteKey: "original-note", repoRoot: checkout, cwd: checkout }, "hook", now), true);
    }
    const verified = await verify();
    assert.notEqual(verified.isError, true, JSON.stringify(verified));
    assert.deepEqual(PullRequestWritingReadResultSchema.parse(JSON.parse((verified.content as { text: string }[])[0]!.text)), {
      repoSlot: scope.repoSlot, workflow: true, writing: frozen.writing, candidate,
    });
    assert.partialDeepStrictEqual(getInspectorPr(`owner/repo#${correctNumber}`), {
      source: kind === "stacked" ? "workflow" : "hook", observedState: "OPEN", observedHeadSha: head, observedHeadRepository: "owner/repo",
      headRefName: "feature", baseRefName: base, observedDefaultBranch: "main", title: target.title,
    });
    if (kind === "non-stacked") assert.partialDeepStrictEqual(getInspectorPr(`owner/repo#${correctNumber}`), {
      sessionId: "original-adopter", noteKey: "original-note", adoptedAt: now,
    });
    assert.equal(await checkEdit(edit), null);
    assert.partialDeepStrictEqual(await checkEdit(edit.replace(url, wrongBaseUrl)), { permissionDecision: "deny" });
    if (kind === "stacked") {
      const lineage = getInspectorPr(`owner/repo#${correctNumber}`)!.stack;
      assert.partialDeepStrictEqual(lineage, { taskId: task.id, parentPrUrl: task.stackPrUrl });
      assert.equal(adoptPr(task.stackPrUrl!, { sessionId: null, repoRoot: checkout, cwd: checkout }, "hook", now), true);
      updateInspectorPr("owner/repo#2212", { observedState: "MERGED" }, now);
      readback.write({ ...target, baseRefName: "main" });
      const retargeted = await verify();
      assert.notEqual(retargeted.isError, true, JSON.stringify(retargeted));
      assert.equal(getInspectorPr(`owner/repo#${correctNumber}`)?.baseRefName, "main");
      assert.deepEqual(getInspectorPr(`owner/repo#${correctNumber}`)?.stack, lineage);
      assert.equal(await checkEdit(edit), null);
    }
  });
}

test("signed publication adopts a remote-only PR head with the reviewed tree despite an upstream poll", async t => {
  const checkout = tempDir("signed-publication-review-");
  const publishingCheckout = tempDir("signed-publication-publisher-");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
  git(checkout, "init", "--quiet", "--initial-branch=feature");
  writeFileSync(join(checkout, "reviewed.txt"), "Reviewed content\n");
  git(checkout, "add", "reviewed.txt");
  git(checkout, ...author, "commit", "--quiet", "-m", "Reviewed work");
  git(checkout, "remote", "add", "origin", "https://github.com/owner/repo.git");
  git(checkout, "remote", "add", "upstream", "https://github.com/org/parent.git");
  git(checkout, "config", "remote.upstream.gh-resolved", "base");
  const reviewedHead = git(checkout, "rev-parse", "HEAD");
  const reviewedTree = git(checkout, "rev-parse", "HEAD^{tree}");

  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => preview(false));
  const github = fakeGithubReadback(t);
  const h = await harness("signed-remote-head", {
    checkout, pullRequest: true, realLedger: true, repositoryHeadOid: reviewedHead,
  });
  t.after(() => h.stop());
  h.contentTree.oid = reviewedTree;
  const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
  t.after(() => fixture.close());
  const candidate = { title: "fix(api): retain the reviewed content", body: "## Impact\n\nReviewed body." };
  const { scope } = await stageReviewedCandidate(h, candidate);
  const runId = await runToAction(h);
  const attemptId = waitingActionAttemptId(h, runId);
  const original = h.store.latestSubmission(runId)!;
  const reviewed = WorkflowContextSnapshotSchema.parse(original.context);
  assert.equal(reviewed.evidence.contentTreeOid, reviewedTree);
  await waitFor(() => h.store.listDeliveries(runId).some(item => item.kind === "session_action" && item.state === "delivered"),
    "the reviewed publication packet was not delivered");

  git(checkout, "clone", "--quiet", "--no-local", checkout, publishingCheckout);
  git(publishingCheckout, ...author, "commit", "--quiet", "--amend", "-m", "Publish reviewed work");
  const publishedHead = git(publishingCheckout, "rev-parse", "HEAD");
  const publishedTree = git(publishingCheckout, "rev-parse", "HEAD^{tree}");
  assert.notEqual(publishedHead, reviewedHead);
  assert.equal(publishedTree, reviewedTree);
  assert.notEqual(spawnSync("git", ["-C", checkout, "cat-file", "-e", `${publishedHead}^{commit}`], { stdio: "ignore" }).status, 0);

  const client = await fixture.connect(signedWorkflowLocator(t, h));
  const number = 2164;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const key = `owner/repo#${number}`;
  const verify = () => client.callTool({ name: "get_pull_request_writing", arguments: {
    ...scope, operation: "publish", pullRequestUrl: url,
  } });
  const pr = {
    ...candidate, state: "OPEN", headRefName: "feature", headRefOid: publishedHead,
    headRepository: { nameWithOwner: "owner/repo" }, baseRefName: "main", repository: { defaultBranchRef: { name: "main" } },
  };
  github.write({ ...pr, commits: { nodes: [{ commit: { oid: reviewedHead, tree: { oid: reviewedTree } } }] } });
  assert.equal((await verify()).isError, true, "tree proof for another commit cannot authorize adoption");
  assert.equal(getInspectorPr(key), null);
  assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
  assert.deepEqual(h.store.listSubmissions(runId), [original]);

  github.write({ ...pr, commits: { nodes: [{ commit: { oid: publishedHead, tree: { oid: publishedTree } } }] } });
  const session = h.registry.getSession(h.sessionId)!;
  const episode = h.registry.workEpisodeForSession(h.sessionId)!;
  const pollObservation = (repository: string, prNumber: number, state: "open" | "closed" = "open") => ({
    url: `https://github.com/${repository}/pull/${prNumber}`, state, headSha: publishedHead, branch: "feature",
    agentSessionId: session.agentSessionId, episodeId: episode.episodeId, observedAt: Date.now(), checks: null,
  });
  const assertRefusedBeforeGitHubRead = async () => {
    const calls = github.calls();
    const refused = await verify();
    assert.equal(refused.isError, true);
    assert.match((refused.content as { text: string }[])[0]!.text, /could not be verified on this handoff/);
    assert.deepEqual(github.calls(), calls);
    assert.equal(getInspectorPr(key), null);
  };
  await t.test("a conflicting origin PR or cached closure still vetoes the signed URL", async t => {
    const poll = t.mock.method(h.registry, "prObservationFor", () => pollObservation("owner/repo", number + 1));
    await assertRefusedBeforeGitHubRead();
    poll.mock.mockImplementation(() => pollObservation("owner/repo", number, "closed"));
    await assertRefusedBeforeGitHubRead();
  });
  await t.test("an explicit Inspector binding still takes precedence over a matching poll", async t => {
    t.mock.method(h.registry, "prObservationFor", () => pollObservation("owner/repo", number));
    const run = h.store.getRun(runId)!;
    assert.partialDeepStrictEqual(run, { status: "waiting_for_action", currentPhase: "session_action" });
    h.store.setRunState(runId, "waiting_for_action", "session_action", withInspectorGate({}, {
      prKey: "org/parent#3130", prUrl: "https://github.com/org/parent/pull/3130",
      targetHeadSha: publishedHead, failedHeadSha: null, enteredAt: Date.now(), lastObservedAt: null,
      observedHeadSha: null, reviewPosture: null, waitReason: null, findingFingerprints: [],
    }));
    try {
      await assertRefusedBeforeGitHubRead();
    } finally {
      h.store.setRunState(runId, "waiting_for_action", "session_action", run.gateState);
    }
  });

  const upstreamPoll = pollObservation("org/parent", 3130);
  h.registry.reconcilePrs(new Map([[h.sessionId, {
    ...upstreamPoll, number: 3130, worktreeHeadSha: reviewedHead, createdAt: upstreamPoll.observedAt, mergedAt: null,
  }]]), new Set());
  assert.partialDeepStrictEqual(h.registry.prObservationFor(h.sessionId), upstreamPoll);
  const verified = await verify();
  assert.notEqual(verified.isError, true, JSON.stringify(verified));
  const response = JSON.parse((verified.content as { text: string }[])[0]!.text);
  assert.deepEqual(PullRequestWritingReadResultSchema.parse(response), {
    repoSlot: scope.repoSlot, workflow: true, writing: reviewed.pullRequestDraft!.writing, candidate,
  });
  assert.partialDeepStrictEqual(getInspectorPr(key), { source: "workflow", observedHeadSha: publishedHead });
  assert.equal(getInspectorPr("org/parent#3130"), null);
  assert.ok(!github.calls().some(call => call.startsWith("pr list")), "signed verification uses the supplied URL");

  h.runActionTurn();
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "the signed publication did not advance its original run");
  assert.partialDeepStrictEqual(h.store.getAttempt(attemptId), {
    state: "completed", output: { expectation: { pullRequestUrl: url, expectedHeadOid: publishedHead, acceptedContentTreeOid: reviewedTree } },
  });
  assert.equal(h.store.latestSubmission(runId)?.parentSubmissionId, original.id);
  assert.equal(git(checkout, "rev-parse", "HEAD"), reviewedHead);
});

test("a delivered workflow draft keeps its reviewed base until a fresh submission", async t => {
  const checkout = tempDir("pr-reviewed-base-change-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=feature");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "Reviewed work");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  const head = git("rev-parse", "HEAD");
  allowFixtureCheckout(t, checkout);
  const h = await harness("reviewed-base-change", { checkout, pullRequest: true, repositoryHeadOid: head, probeEvidence: true });
  h.contentTree.oid = git("rev-parse", "HEAD^{tree}");
  const readback = fakeGithubReadback(t);
  const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
  t.after(async () => { await fixture.close(); await h.stop(); preview(false); changeWriting(null); });
  const task = { id: "reviewed-base-change", kind: "ship", status: "running", repoRoot: checkout,
    worktreePath: checkout, extraRepos: [], intent: "PR base: release/2.x" } as unknown as Task;
  t.mock.method(h.registry, "taskForSession", () => task);
  preview(true);
  changeWriting("## Instructions used at review");
  const candidate = { title: "fix(api): preserve the reviewed destination", body: "## Impact" };
  const { scope, session } = await stageReviewedCandidate(h, candidate);
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "session_action" && d.state === "delivered"), "publication was not delivered");
  assert.ok(h.injected.some(packet => packet.includes("requested base branch `release/2.x`")));
  const reviewed = h.store.latestSubmission(runId)!;
  const captured = WorkflowContextSnapshotSchema.parse(reviewed.context);
  assert.deepEqual(captured.pullRequestBase, { kind: "branch", name: "release/2.x" });
  const client = await fixture.connect(signedWorkflowLocator(t, h));
  const url = "https://github.com/owner/repo/pull/105";
  const publish = (pullRequestUrl?: string) => client.callTool({ name: "get_pull_request_writing", arguments: {
    ...scope, operation: "publish", ...(pullRequestUrl ? { pullRequestUrl } : {}),
  } });
  const snapshot = { ...candidate, state: "OPEN", headRefOid: head, headRefName: "feature",
    headRepository: { nameWithOwner: "owner/repo" }, repository: { defaultBranchRef: { name: "main" } } };
  readback.write({ ...snapshot, baseRefName: "release/2.x" });
  assert.notEqual((await publish(url)).isError, true);
  const readsBeforeChange = readback.calls().length;
  task.intent = "PR base: release/3.x";
  readback.write({ ...snapshot, baseRefName: "release/3.x" });
  for (const refused of [await publish(), await publish(url), await client.callTool({ name: "get_pull_request_policy", arguments: { repoSlot: scope.repoSlot } })]) {
    assert.equal(refused.isError, true);
    assert.match((refused.content as { text: string }[])[0]!.text, /base changed since review.*fresh review/);
  }
  const edit = `MISSION_PR_WRITING_DIGEST=${captured.pullRequestDraft!.writing.digest} gh pr edit ${url} --title '${candidate.title}'`;
  assert.partialDeepStrictEqual(await fixture.checkEdit(session.agentSessionId!, checkout, edit), {
    permissionDecision: "deny", permissionDecisionReason: "The intended pull request base changed since review. Submit a fresh review before publishing.",
  });
  h.adoptPr({ number: 105, key: "owner/repo#105", url });
  h.runActionTurn();
  await h.manager.sweepSessionActions(SETTLED());
  const attempt = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
  assert.equal(attempt.state, "error");
  assert.match(attempt.error!, /base changed since review.*fresh review/);
  assert.equal(readback.calls().length, readsBeforeChange, "the superseding base did not reach adoption or read-back");
  assert.equal(h.store.latestSubmission(runId)?.id, reviewed.id);

  const fresh = await h.manager.resubmit(runId, { requestId: "review-new-base" });
  assert.ok(fresh.ok, JSON.stringify(fresh));
  const next = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
  assert.deepEqual(next.pullRequestBase, { kind: "branch", name: "release/3.x" });
  assert.deepEqual(next.pullRequestDraft?.writing, captured.pullRequestDraft?.writing);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.submissionId === fresh.value.submission.id && d.state === "delivered"),
    "the fresh review did not deliver the new base");
  assert.ok(h.injected.some(packet => packet.includes("requested base branch `release/3.x`")));
  assert.notEqual((await publish(url)).isError, true);
});

test("legacy Inspector blocks a changed reviewed base before preparing a handoff", async t => {
  const task = { id: "legacy-base-change", kind: "ship", status: "running", repoRoot: "/repo",
    worktreePath: "/repo", extraRepos: [], intent: "PR base: release/2.x" } as unknown as Task;
  const h = await harness("legacy-base-change", {
    actions: [], inspector: true, inspectorMissingPrAction: "prepare_pr",
    verdict: () => { task.intent = "PR base: release/3.x"; return "pass"; },
  });
  t.mock.method(h.registry, "taskForSession", () => task);
  t.after(async () => { await h.stop(); preview(false); });
  preview(true);
  const { binding } = await stageReviewedCandidate(h, { title: "fix(api): keep the reviewed destination", body: "## Impact" });
  const submitted = await h.manager.submit(binding.id, { requestId: "legacy-base-change" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const runId = submitted.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "blocked", "Inspector did not require a fresh review");
  const blocked = h.store.getRun(runId)!;
  assert.equal(blocked.currentPhase, "stale_capture");
  assert.match(JSON.stringify(blocked.gateState), /base changed since review.*fresh review/);
  assert.deepEqual(h.store.listDeliveries(runId), []);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context).pullRequestBase,
    { kind: "branch", name: "release/2.x" });
});

test("a verified unchanged checkout settles the ordinary Pull Request action without a draft or GitHub write", async t => {
  const github = fakeGithubReadback(t);
  const prompt = BUILTIN_SESSION_ACTION_SOURCES.find(source => source.slug === "pull-request")!.promptMarkdown;
  const requireSkill = t.mock.fn(() => ({ ok: false as const, message: "Pull Request skill unavailable" }));
  const h = await harness("no-pr-writing-required", {
    pullRequest: true, unchangedRepository: true, trackCiFailures: () => true, requireSkill,
    actions: [{ id: "pr", prompt, skillId: "pull-request" }],
  });
  try {
    preview(true);
    h.captureHead.sha = h.full(h.head.sha);
    const runId = await runToAction(h);
    const snapshot = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
    assert.equal(snapshot.pullRequestDraft, null);
    assert.equal(h.store.readRunPullRequestDraft(h.store.getRun(runId)!.bindingId, runId), null);
    await waitFor(() => h.injected.some(packet => /no changes to publish/.test(packet)), "missing no-change packet");
    const packet = h.injected.find(message => /no changes to publish/.test(message))!;
    assert.match(packet, /^Mission Control session action: /);
    assert.ok(packet.includes(`Run: ${runId}`));
    assert.deepEqual(packet.split("\n\n").slice(1), [
      "The reviewed checkout had no changes to publish. Return a no-change result and leave GitHub untouched.",
    ]);
    await assert.rejects(() => h.manager.pullRequestWriting.read(h.registry.getSession(h.sessionId)!, {
      version: 1, operation: "publish", repoSlot: "repo-01",
    }), /no changes to publish/);
    const attemptId = waitingActionAttemptId(h, runId);
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the no-change Pull Request action did not complete");
    const attempt = h.store.getAttempt(attemptId)!;
    assert.equal(attempt.state, "completed");
    assert.equal(attempt.sessionAction?.promptMarkdown, prompt);
    assert.partialDeepStrictEqual(attempt.output, { expectation: { kind: "no_change" } });
    assert.equal(requireSkill.mock.callCount(), 0);
    assert.deepEqual(h.adopted, []);
    assert.deepEqual(github.calls(), []);
  } finally {
    preview(false);
    await h.stop();
  }
});

test("a checkout change after the no-change proof requires a freshly staged draft", async t => {
  preview(true);
  t.after(() => { preview(false); });
  let changeCapturedTree = () => {};
  const h = await harness("pr-no-change-proof-race", {
    pullRequest: true, unchangedRepository: true, beforeReadContext: () => changeCapturedTree(),
  });
  t.after(() => h.stop());
  h.captureHead.sha = h.full(h.head.sha);
  changeCapturedTree = () => { h.contentTree.oid = h.full("different-tree-after-no-change-proof"); };
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const submitted = await h.manager.submit(bound.value.id, { requestId: "capture-after-no-change-proof" });
  assert.equal(submitted.ok, false);
  assert.match(submitted.message, /checkout changed after the no-change proof. Stage a pull request draft for fresh review/);
  assert.equal(h.contentTree.oid, h.full("different-tree-after-no-change-proof"));
  const run = h.store.activeRunForBinding(bound.value.id)!;
  assert.equal(run.currentPhase, "capture_error");
  assert.deepEqual(h.store.listDeliveries(run.id), []);
  assert.deepEqual(h.injected, []);
});

test("a skill-only workflow action uses standalone writing and cannot read a publishing handoff", async t => {
  const customPrompt = "Use the Pull Request skill to recommend how to describe the work.";
  const h = await harness("standalone-writing-for-skill-action", {
    actions: [{ id: "custom", prompt: customPrompt, skillId: "pull-request", completion: "session_turn" }],
  });
  t.after(() => h.stop());
  t.after(() => { preview(false); changeWriting(null); });
  preview(true);
  const markdown = "Use ## Reviewer notes for the body.";
  changeWriting(markdown);
  const runId = await runToAction(h);
  await waitFor(() => h.injected.length > 0, "the custom action did not reach the session");
  assert.ok(h.injected[0]!.endsWith(customPrompt));
  assert.doesNotMatch(h.injected[0]!, /legacy writing contract|operation publish/);
  const session = h.registry.getSession(h.sessionId)!;
  const scope = { version: 1 as const, repoSlot: "repo-01" };
  const read = await h.manager.pullRequestWriting.read(session, { ...scope, operation: "draft" });
  assert.equal(read.workflow, false);
  assert.equal(read.writing.markdown, markdown);
  await assert.rejects(h.manager.pullRequestWriting.read(session, { ...scope, operation: "publish" }), /No current reviewed pull request handoff/);
  assert.equal(h.store.readRunPullRequestDraft(h.store.getRun(runId)!.bindingId, runId), null);
});

test("an unchanged review delivers a custom skill action before the Pull Request acknowledgment", async t => {
  const github = fakeGithubReadback(t);
  const customPrompt = "Summarize the reviewed changes and verification in the conversation.";
  const prPrompt = BUILTIN_SESSION_ACTION_SOURCES.find(source => source.slug === "pull-request")!.promptMarkdown;
  const skillCommand = "/mission-pull-request";
  const requireSkill = t.mock.fn(() => ({ ok: true as const, command: skillCommand }));
  const h = await harness("no-change-mixed-actions", {
    unchangedRepository: true, requireSkill,
    actions: [
      { id: "custom", prompt: customPrompt, skillId: "pull-request", completion: "session_turn" },
      { id: "pr", prompt: prPrompt, skillId: "pull-request", completion: "pull_request" },
    ],
  });
  try {
    preview(true);
    h.captureHead.sha = h.full(h.head.sha);
    const runId = await runToAction(h);
    assert.equal(WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context).pullRequestDraft, null);

    await waitFor(() => h.injected.length > 0, "the custom action did not reach the session");
    const customPacket = h.injected[0]!;
    assert.ok(customPacket.startsWith(`${skillCommand}\n`));
    assert.ok(customPacket.endsWith(customPrompt));
    assert.doesNotMatch(customPacket, /Return a no-change result|leave GitHub untouched|operation publish|get_pull_request_policy|pullRequestUrl/i);
    const skillCalls = requireSkill.mock.callCount();
    assert.ok(skillCalls >= 2, "custom skill eligibility is checked for preparation and delivery");
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());

    await waitFor(() => h.injected.length > 1, "the Pull Request action did not reach the session");
    const prPacket = h.injected[1]!;
    assert.match(prPacket, /^Mission Control session action: pr-/);
    assert.deepEqual(prPacket.split("\n\n").slice(1), [
      "The reviewed checkout had no changes to publish. Return a no-change result and leave GitHub untouched.",
    ]);
    assert.equal(requireSkill.mock.callCount(), skillCalls);
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the mixed-action workflow did not complete");
    assert.deepEqual(h.adopted, []);
    assert.deepEqual(github.calls(), []);
  } finally {
    preview(false);
    await h.stop();
  }
});

test("an unresolved destination before a timing clause blocks PR settlement but allows the custom skill action to complete", async t => {
  const github = fakeGithubReadback(t);
  const readUnchangedRepository = t.mock.fn(async () => null);
  const h = await harness("ambiguous-pr-base-mixed-actions", {
    readUnchangedRepository,
    actions: [
      { id: "custom", prompt: "Summarize the review in the conversation.", skillId: "pull-request", completion: "session_turn" },
      { id: "pr", prompt: "Publish the reviewed changes.", completion: "pull_request" },
    ],
  });
  const task = { id: "ambiguous-pr-base", kind: "ship", status: "running", repoRoot: "/repo", worktreePath: "/repo", extraRepos: [],
    intent: "Open the pull request to qa while QA is available." } as unknown as Task;
  t.mock.method(h.registry, "taskForSession", () => task);
  try {
    preview(true);
    const { scope, session } = await stageReviewedCandidate(h, { title: "fix: retain reviewed work", body: "Reviewed changes." });
    const runId = await runToAction(h);
    const reviewed = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
    assert.deepEqual(reviewed.pullRequestBase, { kind: "unknown" });
    assert.ok(reviewed.pullRequestDraft);

    await waitFor(() => h.injected.length > 0, "the custom action did not reach the session");
    assert.ok(h.injected[0]!.startsWith("/mission-pull-request\n"));
    assert.ok(h.injected[0]!.endsWith("Summarize the review in the conversation."));
    const customAttempt = waitingActionAttemptId(h, runId);
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getAttempt(customAttempt)?.state, "completed");

    await waitFor(() => h.injected.length > 1, "the Pull Request action did not reach the session");
    assert.match(h.injected[1]!, /Confirm the intended pull request base/);
    await assert.rejects(() => h.manager.pullRequestWriting.read(session, { ...scope, operation: "publish" }),
      /Confirm the intended pull request base/);
    const publication = h.store.listDeliveries(runId).findLast(delivery => delivery.kind === "session_action")!;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    assert.match(h.store.getAttempt(publication.nodeAttemptId!)?.error ?? "", /Confirm the intended pull request base/);
    assert.equal(readUnchangedRepository.mock.callCount(), 0, "an unknown base must never use the repository default");
    assert.deepEqual(github.calls(), []);
  } finally {
    preview(false);
    await h.stop();
  }
});

for (const [id, timing] of [
  ["preparation", "before preparation"],
  ["write", "immediately before delivery"],
  ["settlement", "during the custom turn"],
] as const) {
  test(`a base change ${timing} lets the custom skill action complete and requires fresh review before Pull Request delivery`, async t => {
    const customPrompt = "Summarize the review in the conversation.";
    const task = { id: `changed-pr-base-${id}`, kind: "ship", status: "running", repoRoot: "/repo", worktreePath: "/repo", extraRepos: [],
      intent: "PR base: staging" } as unknown as Task;
    const changeBase = () => { task.intent = "PR base: release/3.x"; };
    const h = await harness(`changed-pr-base-mixed-actions-${id}`, {
      beforeInjectWrite: id === "write" ? changeBase : undefined,
      actions: [
        { id: "custom", prompt: customPrompt, skillId: "pull-request", completion: "session_turn" },
        { id: "pr", prompt: "Publish the reviewed changes.", completion: "pull_request" },
      ],
    });
    t.mock.method(h.registry, "taskForSession", () => task);
    if (id === "preparation") {
      const appendEvent = h.store.appendEvent.bind(h.store);
      t.mock.method(h.store, "appendEvent", (...args: Parameters<typeof appendEvent>) => {
        const event = appendEvent(...args);
        if (args[1] === "persona_verdict") {
          assert.deepEqual(h.store.listDeliveries(args[0]), [], "the review must be complete before the custom action prepares");
          changeBase();
        }
        return event;
      });
    }
    try {
      preview(true);
      await stageReviewedCandidate(h, { title: "fix: retain reviewed work", body: "Reviewed changes." });
      const runId = await runToAction(h);
      const reviewedBase = { kind: "branch", name: "staging" };
      assert.deepEqual(WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context).pullRequestBase, reviewedBase);
      await waitFor(() => h.injected.length > 0, "the custom action did not reach the session");
      const packet = h.injected[0]!;
      assert.ok(packet.startsWith("/mission-pull-request\n"));
      assert.ok(packet.endsWith(customPrompt));
      const readInstruction = /get_pull_request_writing using version (1), operation (draft) and repoSlot (repo-\d+)/.exec(packet);
      assert.ok(readInstruction);
      assert.doesNotMatch(packet, /requested base branch|operation publish|pullRequestUrl|get_pull_request_policy|publication verification/);
      const read = await h.manager.pullRequestWriting.read(h.registry.getSession(h.sessionId)!, {
        version: Number(readInstruction[1]) as 1, operation: readInstruction[2] as "draft", repoSlot: readInstruction[3]!,
      });
      const reviewed = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context).pullRequestDraft;
      assert.ok(reviewed);
      assert.deepEqual(read.writing, reviewed.writing);
      assert.equal(read.candidate, undefined);
      const customAttempt = waitingActionAttemptId(h, runId);

      if (id === "settlement") changeBase();
      assert.equal(task.intent, "PR base: release/3.x");
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
      assert.equal(h.store.getAttempt(customAttempt)?.state, "completed");
      await waitFor(() => h.store.getRun(runId)?.status === "blocked", "the Pull Request action must ask for fresh review");
      const continuation = h.store.latestSubmission(runId)!;
      assert.deepEqual(WorkflowContextSnapshotSchema.parse(continuation.context).pullRequestBase, reviewedBase);
      const publication = h.store.listAttempts(continuation.id).find(attempt => attempt.nodeId === "pr");
      assert.match(publication?.error ?? "", /base changed since review.*fresh review/);
      assert.equal(h.injected.length, 1, "the publisher must not receive a new base without review");
    } finally {
      preview(false);
      await h.stop();
    }
  });
}

test("retrying an interrupted no-change capture checks Git again before authorizing no-change publication", async t => {
  preview(true);
  t.after(() => { preview(false); });
  let proofReads = 0;
  let gitProof: { headOid: string; treeOid: string; baseOid: string; baseRef: string } | null = null;
  const h = await harness("retry-no-change-capture", {
    pullRequest: true, readUnchangedRepository: async () => { proofReads++; return gitProof; },
  });
  t.after(() => h.stop());
  const headOid = h.full(h.head.sha);
  h.captureHead.sha = headOid;
  gitProof = { headOid, treeOid: h.contentTree.oid, baseOid: headOid, baseRef: "origin/main" };
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const persist = h.store.updateSubmissionCapture.bind(h.store);
  const checkpoint = t.mock.method(h.store, "updateSubmissionCapture", (...args: Parameters<typeof persist>) => {
    const submission = persist(...args);
    if (WorkflowContextSnapshotSchema.parse(submission.context).pullRequestDraft === null) {
      h.store.setSubmissionState(submission.id, "failed", Date.now());
      h.store.setRunState(submission.runId, "blocked", "capture_interrupted", { error: "Capture interrupted after checkpoint." }, Date.now());
      throw new Error("Capture interrupted after checkpoint.");
    }
    return submission;
  });
  const initial = await h.manager.submit(bound.value.id, { requestId: "interrupted-no-change-capture" });
  assert.equal(initial.ok, false);
  checkpoint.mock.restore();
  const runId = h.store.activeRunForBinding(bound.value.id)!.id;
  const submission = h.store.latestSubmission(runId)!;
  assert.equal(WorkflowContextSnapshotSchema.parse(submission.context).pullRequestDraft, null);
  assert.equal(proofReads, 1);

  h.contentTree.oid = h.full("changed-tree-before-retry");
  gitProof = null;
  const retried = await h.manager.resubmit(runId, { requestId: "interrupted-no-change-capture" });
  assert.equal(retried.ok, false);
  assert.match(retried.message, /Prepare and stage the pull request draft for repo-01 before review/);
  assert.equal(proofReads, 2);
  assert.equal(h.store.latestSubmission(runId)?.id, submission.id);
  assert.equal(h.store.getRun(runId)?.currentPhase, "capture_error");
  assert.deepEqual(h.store.listDeliveries(runId), []);
  assert.deepEqual(h.injected, []);
});

for (const missingPrAction of ["offer_prepare_pr", "prepare_pr"] as const) {
  const staged = missingPrAction === "prepare_pr";
  test(`a verified unchanged checkout completes legacy Inspector with ${missingPrAction}${staged ? " and a staged candidate" : ""}`, async t => {
    const github = fakeGithubReadback(t);
    const h = await harness(`legacy-unchanged-${missingPrAction}`, {
      actions: [],
      inspector: true,
      inspectorMissingPrAction: missingPrAction,
      unchangedRepository: true,
    });
    try {
      preview(true);
      h.captureHead.sha = h.full(h.head.sha);
      let bindingId: string;
      if (staged) {
        const { binding } = await stageReviewedCandidate(h, { title: "fix(api): reviewed context", body: "## Impact" });
        assert.ok(h.store.readStagedPullRequestDraft(binding.id, "repo-01")?.candidate);
        bindingId = binding.id;
      } else {
        const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
        assert.ok(bound.ok);
        bindingId = bound.value.id;
      }
      const submitted = await h.manager.submit(bindingId, { requestId: missingPrAction });
      assert.ok(submitted.ok, JSON.stringify(submitted));
      const runId = submitted.value.run.id;
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "unchanged legacy Inspector run did not reach End");
      assert.equal(WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context).pullRequestDraft, null);
      assert.equal(h.store.readRunPullRequestDraft(h.store.getRun(runId)!.bindingId, runId), null);
      assert.deepEqual(h.store.listDeliveries(runId), []);
      assert.equal(h.store.getRun(runId)?.inspectorPrKey, null);
      assert.deepEqual(github.calls(), []);
    } finally {
      preview(false);
      await h.stop();
    }
  });
}

test("legacy Inspector requires a draft when Git cannot prove the checkout is unchanged", async () => {
  const h = await harness("legacy-unproven-checkout", {
    actions: [], inspector: true, inspectorMissingPrAction: "prepare_pr",
  });
  try {
    preview(true);
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
    assert.ok(bound.ok);
    const submitted = await h.manager.submit(bound.value.id, { requestId: "legacy-unproven-checkout" });
    assert.equal(submitted.ok, false);
    assert.match(submitted.message, /Prepare and stage the pull request draft for repo-01/);
  } finally {
    preview(false);
    await h.stop();
  }
});

test("legacy Inspector requires a fresh draft when origin drops the reviewed checkout during review", async t => {
  const checkout = tempDir("pr-legacy-rewritten-base-checkout-");
  const origin = tempDir("pr-legacy-rewritten-base-origin-");
  const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git(origin, "init", "--bare", "--quiet");
  git(checkout, "init", "--quiet", "--initial-branch=feature");
  git(checkout, "config", "user.name", "Workflow test");
  git(checkout, "config", "user.email", "workflow@example.com");
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", "Initial base");
  const initialBase = git(checkout, "rev-parse", "HEAD");
  writeFileSync(join(checkout, "reviewed.txt"), "Work for release 2.x\n");
  git(checkout, "add", "reviewed.txt");
  git(checkout, "commit", "--quiet", "-m", "Reviewed work");
  const head = git(checkout, "rev-parse", "HEAD");
  git(checkout, "remote", "add", "origin", origin);
  git(checkout, "push", "--quiet", "origin", "HEAD:refs/heads/release/2.x");
  allowFixtureCheckout(t, checkout);
  const github = fakeGithubReadback(t);
  const h = await harness("legacy-rewritten-base", {
    actions: [], inspector: true, inspectorMissingPrAction: "prepare_pr", checkout,
    repositoryHeadOid: head, readUnchangedRepository,
    verdict: () => {
      git(origin, "update-ref", "refs/heads/release/2.x", initialBase);
      return "pass";
    },
  });
  t.after(() => h.stop());
  preview(true);
  t.after(() => { preview(false); });
  const task = { kind: "ship", status: "running", repoRoot: checkout, worktreePath: checkout, extraRepos: [],
    intent: "Open the PR into release/2.x" } as unknown as Task;
  t.mock.method(h.registry, "taskForSession", () => task);
  h.contentTree.oid = git(checkout, "rev-parse", "HEAD^{tree}");
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const submitted = await h.manager.submit(bound.value.id, { requestId: "legacy-rewritten-base" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const { id } = submitted.value.run;
  await waitFor(() => h.store.getRun(id)?.status !== "running", "legacy Inspector did not settle its no-change check");
  const run = h.store.getRun(id)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "stale_capture");
  assert.match(JSON.stringify(run.gateState), /Stage a pull request draft and submit a fresh review/);
  assert.equal(WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(id)!.context).pullRequestDraft, null);
  assert.equal(git(checkout, "rev-parse", "refs/remotes/origin/release/2.x"), head);
  assert.equal(git(origin, "rev-parse", "refs/heads/release/2.x"), initialBase);
  assert.deepEqual(h.store.listDeliveries(id), []);
  assert.deepEqual(github.calls(), []);

  const retry = await h.manager.resubmit(id, { requestId: "legacy-rewritten-base-fresh-review" });
  assert.equal(retry.ok, false);
  assert.match(retry.message, /Prepare and stage the pull request draft for repo-01/);
  assert.notEqual(h.store.latestSubmission(id)?.id, submitted.value.submission.id);
});

test("a pending legacy Inspector no-change check cannot complete a cancelled run", async t => {
  const releaseProof = deferred();
  let proofReads = 0;
  const h = await harness("legacy-cancelled-no-change", {
    actions: [], inspector: true, inspectorMissingPrAction: "prepare_pr",
    readUnchangedRepository: async (_checkout, headOid) => {
      if (++proofReads > 1) await releaseProof.promise;
      return { headOid, treeOid: h.contentTree.oid, baseOid: headOid, baseRef: "origin/main" };
    },
  });
  t.after(async () => {
    releaseProof.resolve();
    await h.stop();
    preview(false);
  });
  preview(true);
  h.captureHead.sha = h.full(h.head.sha);
  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const submitted = await h.manager.submit(bound.value.id, { requestId: "legacy-cancelled-no-change" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const { id } = submitted.value.run;
  await waitFor(() => proofReads === 2, "legacy Inspector did not start the final no-change check");
  assert.ok(h.manager.cancel(id, "cancel-no-change-check").ok);
  releaseProof.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.store.getRun(id)?.status, "cancelled");
  assert.deepEqual(h.store.listDeliveries(id), []);
});

test("workflow publication policy sections survive renamed skill headings", () => {
  const contract = readFileSync(new URL("../skills/pull-request/PUBLICATION.md", import.meta.url), "utf8");
  const renamed = contract.replace("## Pull request creation policy", "## Before opening a pull request")
    .replace("## Pull request publication verification", "## Verify the published pull request");
  const sections = workflowPullRequestPolicySections(renamed);
  assert.match(sections, /^## Before opening a pull request\n/);
  assert.match(sections, /get_pull_request_policy/);
  assert.match(sections, /## Verify the published pull request\n/);
  assert.match(sections, /read back its URL, published title and body from GitHub/);
  assert.match(sections, /For authorized writes, repair mismatches and verify again before reporting completion/);
  assert.doesNotMatch(sections, /mission:pr-publication|## Opening the pull request/);
  assert.throws(() => workflowPullRequestPolicySections(renamed.replace("<!-- mission:pr-publication:verification:end -->", "")),
    /Missing pull request publication section verification/);
});

test("GitHub read-back verifies the exact title, body, head and planned comment", async t => {
  const checkout = tempDir("writing-fake-github-");
  const { write, fail, requestedCursors, calls } = fakeGithubReadback(t);
  const head = "a".repeat(40);
  const candidate = { title: "fix(api)!: retain reviewed changes", body: "## Impact", comment: "## Proof", attachments: "comment" as const };
  const draft: PullRequestDraft = {
    repoSlot: "repo-01", repoRoot: checkout, checkout,
    writing: { version: 1, source: "personal", digest: "0".repeat(64), markdown: "Write meaningful verification" },
    candidate,
  };
  const url = "https://github.com/owner/repo/pull/2";
  const source = { head, branch: "topic", repository: "owner/repo" };
  const current = {
    state: "OPEN", headRefOid: head, headRefName: "topic", headRepository: { nameWithOwner: "Owner/Repo" },
    baseRefName: "main", repository: { defaultBranchRef: { name: "main" } },
    title: candidate.title, body: candidate.body, comments: {
      nodes: [{
        id: "comment", url: url + "#issuecomment-2", updatedAt: "2026-12-01T00:00:00Z", author: { __typename: "User", login: "operator" },
        body: candidate.comment + "\n\n![Proof of the working control](https://github.com/user-attachments/assets/attachment-id)",
      }], pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
  write(current);
  await t.test("a URL in a different repository is rejected before any GitHub read", async () => {
    const problem = await readPullRequestPublication(draft, "https://github.com/owner/other-repo/pull/2",
      source, { kind: "default" });
    assert.deepEqual(calls(), []);
    assert.deepEqual(problem, { kind: "failed", detail: "GitHub could not confirm the reviewed repository of the pull request." });
  });
  assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }), { kind: "verified", headOid: head });
  await t.test("a title-only mismatch blocks read-back even when body, head and comment match", async () => {
    write({ ...current, title: "fix(api): a title that was never reviewed" });
    assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
      { kind: "failed", detail: "The published title or body differs from the reviewed pull request draft." });
  });
  write({ ...current, body: "## Changed after review" });
  assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
    { kind: "failed", detail: "The published title or body differs from the reviewed pull request draft." });
  write({ ...current, headRefOid: "b".repeat(40) });
  assert.deepEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
    { kind: "failed", detail: "GitHub could not confirm the reviewed repository, source branch, and head of the pull request.",
      observation: { headOid: "b".repeat(40), state: "OPEN" } });
  write({ ...current, comments: { ...current.comments, nodes: [] } });
  assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
    { kind: "failed", detail: "GitHub does not contain the reviewed pull request comment." });

  await t.test("body placement requires a GitHub attachment link with alt text and preserves the reviewed prose", async () => {
    const bodyDraft = { ...draft, candidate: { title: candidate.title, body: candidate.body, attachments: "body" as const } };
    const bodyWithAttachment = candidate.body + "\n\n![Updated settings control](https://github.com/user-attachments/assets/body-proof)";
    write({ ...current, body: bodyWithAttachment });
    assert.partialDeepStrictEqual(await readPullRequestPublication(bodyDraft, url, source, { kind: "default" }), { kind: "verified", headOid: head });
    for (const body of [candidate.body, bodyWithAttachment + "\n\nExtra unreviewed prose."]) {
      write({ ...current, body });
      assert.partialDeepStrictEqual(await readPullRequestPublication(bodyDraft, url, source, { kind: "default" }),
        { kind: "failed", detail: "The published title or body differs from the reviewed pull request draft." });
    }
  });

  const nextPage = (endCursor: string) => ({ headRefOid: head, state: "OPEN",
    comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor } } });
  await t.test("a matching required comment on the third page passes", async () => {
    write({ ...current, ...nextPage("page-2") });
    write(nextPage("page-3"), "page-2");
    write({ ...current, comments: { ...current.comments, pageInfo: { hasNextPage: true, endCursor: "page-4" } } }, "page-3");
    assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }), { kind: "verified", headOid: head });
    assert.deepEqual(requestedCursors(), ["page-2", "page-3"]);
  });
  await t.test("a matching required comment on the fourth page is beyond the read-back limit", async () => {
    write(nextPage("page-4"), "page-3");
    write(current, "page-4");
    assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
      { kind: "failed", detail: "GitHub could not confirm the reviewed pull request comment within the read-back limit." });
    assert.deepEqual(requestedCursors().slice(2), ["page-2", "page-3"]);
  });
  await t.test("a failed fetch for the next comment page is retryable", async () => {
    write({ ...current, ...nextPage("unavailable-page") });
    fail("unavailable-page");
    assert.equal((await readPullRequestPublication(draft, url, source, { kind: "default" })).kind, "unavailable");
    assert.equal(requestedCursors().at(-1), "unavailable-page");
  });
  await t.test("an invalid comment connection on a fetched page is retryable", async () => {
    write({ ...current, ...nextPage("invalid-page") });
    write({ ...current, comments: { nodes: [] } }, "invalid-page");
    assert.equal((await readPullRequestPublication(draft, url, source, { kind: "default" })).kind, "unavailable");
    assert.equal(requestedCursors().at(-1), "invalid-page");
  });
  await t.test("a matching later comment on a moved or closed PR keeps verification waiting", async () => {
    write({ ...current, ...nextPage("publication-changed") });
    for (const change of [{ headRefOid: "b".repeat(40) }, { state: "CLOSED" }]) {
      write({ ...current, ...change }, "publication-changed");
      assert.equal((await readPullRequestPublication(draft, url, source, { kind: "default" })).kind, "unavailable");
      assert.equal(requestedCursors().at(-1), "publication-changed");
    }
    write(current, "publication-changed");
    assert.partialDeepStrictEqual(await readPullRequestPublication(draft, url, source, { kind: "default" }),
      { kind: "verified", headOid: head });
  });
});

for (const [index, [scenario, name]] of ([
  ["same-tree", "Pull Request read-back advances the original attempt on a moved head with the reviewed tree"],
  ["inspector-same-tree", "Inspector completes on the verified remote-only head of a Pull Request continuation"],
  ["inspector-remote-adoption", "Inspector recovers a remote-only PR adoption without a poller candidate"],
  ["changed-tree", "Pull Request read-back rejects a moved head with a different tree"],
  ["changed-comment", "Pull Request read-back still checks the reviewed comment after the head moves"],
  ["newer-poll", "Pull Request read-back waits if a newer poll contradicts the verified head"],
  ["newer-inspection", "Pull Request read-back waits if Inspector sees a different head during read-back"],
  ["adopted-head-moved", "Pull Request read-back waits when GitHub returns the adopted head after a newer poll saw it move"],
  ["adopted-head-closed", "Pull Request read-back waits when GitHub returns the adopted head after Inspector saw a closure"],
  ["stale-closure", "Pull Request read-back retries a stale CLOSED response after a newer poll sees a reopened PR"],
  ["stale-head-mismatch", "Pull Request read-back retries a stale head mismatch after a newer poll sees the reviewed head"],
  ["missing-moved-tree", "Pull Request read-back retries when the moved head has no tree yet"],
  ["older-tree-node", "Pull Request read-back retries when GitHub returns the previous commit's tree"],
] as const).entries()) {
  test(name, async t => {
    const pollSawMove = scenario === "adopted-head-moved";
    const inspectorSawClosure = scenario === "adopted-head-closed";
    const staleClosure = scenario === "stale-closure";
    const staleHeadMismatch = scenario === "stale-head-mismatch";
    const adoptsMovedHead = scenario === "inspector-remote-adoption";
    const inspector = scenario === "inspector-same-tree" || adoptsMovedHead;
    const missingExactTree = scenario === "missing-moved-tree" || scenario === "older-tree-node";
    const readAdoptedHead = pollSawMove || inspectorSawClosure || staleClosure;
    const checkout = tempDir("pr-moved-during-readback-");
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
    git("init", "--quiet", "--initial-branch=feature");
    writeFileSync(join(checkout, "reviewed.txt"), "Reviewed content\n");
    git("add", "reviewed.txt");
    git(...author, "commit", "--quiet", "-m", "Reviewed work");
    git("remote", "add", "origin", "https://github.com/owner/repo.git");
    const adoptedHead = git("rev-parse", "HEAD");
    const reviewedTree = git("rev-parse", "HEAD^{tree}");
    const movedTree = scenario === "changed-tree" || pollSawMove || staleHeadMismatch
      ? execFileSync("git", ["-C", checkout, "mktree"], { input: "", encoding: "utf8" }).trim() : reviewedTree;
    const publisher = inspector ? tempDir("inspector-remote-head-") : checkout;
    if (inspector) git("clone", "--quiet", "--no-local", checkout, publisher);
    const movedHead = execFileSync("git", ["-C", publisher, ...author, "commit-tree", movedTree,
      "-m", "Amend the published commit"], { encoding: "utf8" }).trim();
    assert.notEqual(movedHead, adoptedHead);
    if (inspector) {
      assert.equal(spawnSync("git", ["-C", checkout, "cat-file", "-e", `${movedHead}^{commit}`], { stdio: "ignore" }).status, 128);
    }

    allowFixtureCheckout(t, checkout);
    preview(true);
    t.after(() => preview(false));
    const github = fakeGithubReadback(t);
    const h = await harness(`pr-moved-during-readback-${scenario}`, {
      checkout, pullRequest: true, realLedger: true, repositoryHeadOid: adoptedHead, inspector,
      resolveCommit: inspector ? async (_root, sha) => git("rev-parse", "--verify", `${sha}^{commit}`) : undefined,
      resolveCommitTree: inspector ? async (_root, sha) => git("rev-parse", "--verify", `${sha}^{tree}`) : undefined,
    });
    t.after(() => h.stop());
    h.contentTree.oid = reviewedTree;
    const candidate = { title: "fix(api): keep the reviewed response", body: "## Impact", comment: "Reviewed verification notes." };
    await stageReviewedCandidate(h, candidate);
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "session_action" && d.state === "delivered"),
      "the publication packet was not delivered");
    const attemptId = waitingActionAttemptId(h, runId);
    const original = h.store.latestSubmission(runId)!;
    h.runActionTurn();
    h.registry.reconcilePrs(new Map(), new Set());
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");

    const number = 2170 + index;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const key = `owner/repo#${number}`;
    const pr = {
      title: candidate.title, body: candidate.body, state: "OPEN", headRefName: "feature", headRefOid: adoptedHead,
      headRepository: { nameWithOwner: "owner/repo" }, baseRefName: "main", repository: { defaultBranchRef: { name: "main" } },
    };
    github.writeBranchMatches([{ url, state: "OPEN" }]);
    github.write(adoptsMovedHead ? { ...pr, headRefOid: movedHead,
      commits: { nodes: [{ commit: { oid: movedHead, tree: { oid: reviewedTree } } }] } } : pr);
    // The publication read also asks for the reviewed comment. Hold its response when
    // modeling a newer observation of the same PR during that read.
    const readHead = readAdoptedHead ? adoptedHead : movedHead;
    const readTree = readAdoptedHead ? reviewedTree : movedTree;
    const headCommit = {
      oid: scenario === "older-tree-node" ? adoptedHead : readHead,
      ...(scenario === "missing-moved-tree" ? {} : { tree: { oid: readTree } }),
    };
    const publicationResponse = { ...pr, state: staleClosure ? "CLOSED" : "OPEN", headRefOid: readHead,
      commits: { nodes: [{ commit: headCommit }] },
      comments: { nodes: [{ id: "proof", url: `${url}#issuecomment-1`, updatedAt: "2026-12-01T00:00:00Z",
        author: { __typename: "User", login: "operator" },
        body: scenario === "changed-comment" ? "Changed verification notes." : candidate.comment,
      }], pageInfo: { hasNextPage: false, endCursor: null } },
    };
    github.writePublication(publicationResponse);
    assert.equal(getInspectorPr(key), null);
    const reads = () => github.calls().filter(call => call.startsWith("api graphql")).length;
    const newerObservation = readAdoptedHead || staleHeadMismatch || scenario === "newer-poll" || scenario === "newer-inspection";
    const release = newerObservation ? github.holdPublicationResponse() : null;
    try {
      assert.equal(h.manager.retry(runId, { requestId: "recheck-before-head-moves", nodeAttemptId: attemptId }, SETTLED()).ok, true);
      if (release) {
        await waitFor(() => reads() === 2, "publication read-back did not start");
        // The newer observation can supersede either the adopted head or a replacement commit.
        const observedAt = Date.now();
        if (inspectorSawClosure) {
          updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt }, observedAt);
        } else if (scenario === "newer-inspection") {
          updateInspectorPr(key, { observedHeadSha: adoptedHead, observedAt }, observedAt);
        } else {
          const observedHead = pollSawMove ? movedHead : adoptedHead;
          const session = h.registry.getSession(h.sessionId)!;
          const episode = h.registry.workEpisodeForSession(h.sessionId)!;
          h.registry.reconcilePrs(new Map([[h.sessionId, {
            number, url, state: "open", headSha: observedHead, worktreeHeadSha: adoptedHead, observedAt,
            branch: "feature", agentSessionId: session.agentSessionId, episodeId: episode.episodeId,
            createdAt: observedAt, mergedAt: null, checks: null,
          }]]), new Set());
          assert.partialDeepStrictEqual(h.registry.prObservationFor(h.sessionId), { url, observedAt, headSha: observedHead });
        }
      }
    } finally {
      release?.();
    }
    await h.settle();
    if (!adoptsMovedHead) assert.equal(reads(), 2);
    assert.partialDeepStrictEqual(getInspectorPr(key), {
      source: "workflow", observedHeadSha: adoptsMovedHead ? movedHead : adoptedHead,
      state: inspectorSawClosure ? "closed" : "open",
    });
    assert.equal(h.store.runSummary(runId)?.round, original.round);
    assert.equal(h.injected.length, 1);
    if (scenario === "same-tree" || inspector) {
      assert.equal(h.store.getRun(runId)?.status, inspector ? "waiting_for_inspector" : "completed");
      assert.partialDeepStrictEqual(h.store.getAttempt(attemptId), {
        state: "completed", output: { expectation: { pullRequestUrl: url, expectedHeadOid: movedHead, acceptedContentTreeOid: reviewedTree } },
      });
      assert.equal(h.store.latestSubmission(runId)?.parentSubmissionId, original.id);
      if (inspector) {
        assert.equal(h.registry.getSession(h.sessionId)?.prUrl, null);
        assert.equal(git("rev-parse", "HEAD"), adoptedHead);
        await observeCleanInspectorReview(h, number, movedHead, Date.now());
        await h.settle();
        assert.partialDeepStrictEqual(h.store.getRun(runId), { status: "completed",
          gateState: { targetHeadSha: movedHead } });
        assert.equal(h.store.latestSubmission(runId)?.round, original.round);
      }
    } else if (newerObservation || missingExactTree) {
      assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
      assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
      assert.deepEqual(h.store.listSubmissions(runId), [original]);
      if (staleClosure || staleHeadMismatch || missingExactTree) {
        const expectedHeadOid = missingExactTree ? movedHead : adoptedHead;
        github.writePublication({ ...publicationResponse, state: "OPEN", headRefOid: expectedHeadOid, commits: { nodes: [{ commit: {
          oid: expectedHeadOid, tree: { oid: reviewedTree },
        } }] } });
        await h.manager.sweepSessionActions(SETTLED());
        assert.equal(reads(), 3);
        assert.equal(h.store.getRun(runId)?.status, "completed");
        assert.partialDeepStrictEqual(h.store.getAttempt(attemptId), {
          state: "completed", output: { expectation: { pullRequestUrl: url, expectedHeadOid, acceptedContentTreeOid: reviewedTree } },
        });
        assert.equal(h.store.latestSubmission(runId)?.parentSubmissionId, original.id);
        assert.equal(h.store.runSummary(runId)?.round, original.round);
        assert.equal(h.injected.length, 1);
      }
    } else {
      assert.equal(h.store.getRun(runId)?.status, "blocked");
      assert.match(h.store.getAttempt(attemptId)?.error ?? "", scenario === "changed-tree"
        ? /could not confirm the reviewed repository, source branch, and head/ : /does not contain the reviewed pull request comment/);
      assert.deepEqual(h.store.listSubmissions(runId), [original]);
    }
  });
}

for (const [index, [outcome, failure, taskIntent, explicitBase]] of ([
  ["blocks on mismatched GitHub content", "content"],
  ["completes after read-back and creates with the live draft policy", null],
  ["keeps the adopted attempt waiting until GitHub read-back recovers", "readback-unavailable"],
  ["blocks when GitHub read-back reports the adopted PR closed", "closed"],
  ["blocks a newly created stacked PR targeting the wrong base", "base"],
  ["blocks a PR from a different source repository with the reviewed branch and commit", "source"],
  ["settles a non-stacked PR on the requested base before a comma-separated follow-up", "requested-base"],
  ["settles a PR on the explicitly named base inside a task sentence", "requested-base-within-task", "Fix the crash and open a PR against release/2.x"],
  ["settles a non-stacked PR on the requested base introduced by into", "requested-base-into", "Open the PR into release/2.x"],
  ["settles a non-stacked PR on the requested base introduced by to", "requested-base-to", "Open the pull request to release/2.x."],
  ["settles a non-stacked PR on a single-segment release base introduced by to", "requested-base-single", "Open the pull request to release-2.x.", "release-2.x"],
  ["settles a PR on a plain base introduced by to before a separate instruction", "requested-base-to-plain", "Open the pull request to staging, then report the URL.", "staging"],
  ["settles a PR on a plain base before a coordinated follow-up", "requested-base-to-and-then", "Open the pull request to staging and then report the URL", "staging"],
  ["settles a PR on staging named at the end of the request", "requested-base-to-terminal", "Open a PR to staging!", "staging"],
  ["settles a PR on staging before a coordinated evidence instruction", "requested-base-to-and-evidence",
    "Open the pull request to staging and include the verification results.", "staging"],
  ["settles a PR after a failed readback from a superseded turn", "prior-turn"],
  ["settles a PR on a plain base before a URL report", "requested-base-to-and-report", "Open the pull request to staging and report the URL", "staging"],
  ["settles a PR on a plain base before a comma and URL report", "requested-base-to-comma-report", "Open the pull request to staging, and report the URL.", "staging"],
  ["settles a PR on a plain base before a request to send the link", "requested-base-to-send-link", "Open the pull request to staging and send me the link", "staging"],
  ["settles a PR on a plain base introduced by to before a new sentence", "requested-base-to-sentence", "Open the pull request to staging. Then report the URL.", "staging"],
  ["settles on the default base when to introduces a purpose clause", null, "Open the pull request to verify the results and report the URL."],
  ["settles on the default base when review is the standalone purpose", null, "Create a PR to review"],
  ["settles a non-stacked PR on an explicit base before a new sentence", "requested-base-sentence", "Open the pull request against release/2.x. Include the migration notes."],
  ["settles a PR after removing sentence punctuation from its base", "requested-base-terminal-punctuation", "Open the PR against release/2.x!"],
  ["settles a non-stacked PR on an explicit base before a purpose clause", "requested-base-purpose", "Open the pull request against release/2.x so QA can test it."],
  ["settles a non-stacked draft PR on the named base", "requested-base-draft", "Open a draft PR against release/2.x"],
  ["settles a draft PR on the named base before running CI", "requested-base-before-ci", "Open a draft PR against release/2.x before running CI"],
  ["settles a draft PR targeting the named base before handing off", "requested-base-before-handoff", "Open a draft PR targeting release/2.x before handing off"],
  ["settles a PR on the named base before a trailing with clause", "requested-base-with", "Open the pull request against release/2.x with a concise verification summary"],
  ["settles a PR on the named base before a trailing for clause", "requested-base-for", "Open the pull request targeting release/2.x for the next release"],
  ["settles a draft PR on a base introduced by on", "requested-base-on", "Open a draft PR on release/2.x before running CI"],
  ["settles a draft PR on the simple base staging", "requested-base-staging", "Open the draft PR on staging.", "staging"],
  ["settles a PR on the named base after the GitHub platform qualifier", "requested-base-github", "Open the pull request on GitHub against staging.", "staging"],
  ["settles a non-stacked PR on a plus-sign base from an explicit directive", "requested-base-plus", "PR base: release+hotfix", "release+hotfix"],
  ["settles a non-stacked PR on a plus-sign base from quoted prose", "requested-base-plus-prose", "Open the pull request against `release+hotfix`.", "release+hotfix"],
  ["settles a non-stacked PR on a plus-sign base from a GitHub CLI argument", "requested-base-plus-cli", "`gh pr create --base release+hotfix`", "release+hotfix"],
  ["settles a non-stacked PR on a plus-sign base from a GitHub REST argument", "requested-base-plus-rest", 'gh api "repos/$repo/pulls" -f "base=release+hotfix" --jq .html_url', "release+hotfix"],
  ["blocks a non-stacked PR on the default when the task explicitly requested a different base", "requested-base-default"],
] as const).entries()) {
  test(`Pull Request action ${outcome}`, async t => {
    const checkout = tempDir("pr-action-reviewed-checkout-");
    execFileSync("git", ["-C", checkout, "init", "--quiet"]);
    execFileSync("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/owner/repo.git"]);
    allowFixtureCheckout(t, checkout);
    const checkedBases: (string | undefined)[] = [];
    const h = await harness(`writing-pr-action-${failure ?? index}`, { pullRequest: true, checkout,
      readUnchangedRepository: async (_checkout, _head, base) => { checkedBases.push(base); return null; },
    });
    t.after(() => h.stop());
    const githubReadback = fakeGithubReadback(t);
    const github = await prCreationFixture(h.registry, checkout, { port, workflows: h.manager });
    t.after(() => github.close());
    t.after(() => { preview(false); });
    t.after(() => changeWriting(null));
    try {
      const requestedBase = failure?.startsWith("requested-base") ? explicitBase ?? "release/2.x" : null;
      const createsOnRequestedBase = requestedBase && failure !== "requested-base-default";
      if (failure === "base" || requestedBase || taskIntent) {
        const explicitBaseIntent = taskIntent ?? `Open the pull request against ${requestedBase}, then report the URL.`;
        const task = { id: "stacked-created-pr-task", kind: "ship", status: "running", repoRoot: checkout, worktreePath: checkout, extraRepos: [],
          ...(failure === "base" ? {
            stackParentTaskId: "stacked-created-pr-parent", stackBaseBranch: "plan/customize-pull-request-skill",
            stackPrUrl: "https://github.com/owner/repo/pull/2213",
          } : { intent: explicitBaseIntent }) } as unknown as Task;
        t.mock.method(h.registry, "taskForSession", () => task);
      }
      preview(true);
      changeWriting("Use ## Impact for the body.");
      await github.setPolicy(false);
      const candidate = { title: "fix(api): retain the reviewed title", body: "## Impact\n\nKeep the reviewed body." };
      const { scope, binding } = await stageReviewedCandidate(h, candidate);
      if (requestedBase) {
        // Older primary bindings can lack the denormalized root. The issued slot is authoritative.
        openDb().prepare("UPDATE workflow_bindings SET session_repo_root = NULL WHERE id = ?").run(binding.id);
      }
      const runId = await runToAction(h);
      const submission = h.store.latestSubmission(runId)!;
      const reviewed = WorkflowContextSnapshotSchema.parse(submission.context);
      assert.deepEqual(reviewed.pullRequestDraft?.candidate, candidate);
      if (requestedBase) assert.deepEqual(reviewed.pullRequestBase, { kind: "branch", name: requestedBase });
      else if (taskIntent && !failure) assert.deepEqual(reviewed.pullRequestBase, { kind: "default" });
      assert.deepEqual(github.operations, [], "draft status is independent of the review");
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "session_action" && d.state === "delivered"),
        "the publication packet was not delivered");
      const delivered = h.store.listDeliveries(runId).find(d => d.kind === "session_action" && d.state === "delivered")!;
      const advertisedBase = /task's requested base branch `([^`]+)`/.exec(delivered.payload)?.[1];
      if (requestedBase) assert.equal(advertisedBase, requestedBase);
      const instructions = /Immediately before creating each PR, call Mission Control's `(\w+)` tool\.[\s\S]*?When `alwaysDraftPr` is `true`, create every new PR as a draft by adding `(-F) (draft=true)`/.exec(delivered.payload);
      assert.ok(instructions, "the delivered instructions must direct the publisher to read the live policy just before REST creation");
      const contract = readFileSync(new URL("../skills/pull-request/PUBLICATION.md", import.meta.url), "utf8");
      assert.ok(delivered.payload.includes(workflowPullRequestPolicySections(contract)), "the publisher receives the native skill's shared policy");

      changeWriting("Use the new settings only for new work.");
      await github.setPolicy(true);
      const publisher = await github.connect(signedWorkflowLocator(t, h));
      const publishedDraft = await publisher.callTool({
        name: "get_pull_request_writing", arguments: { ...scope, operation: "publish" },
      });
      assert.notEqual(publishedDraft.isError, true, JSON.stringify(publishedDraft));
      const publication = PullRequestWritingReadResultSchema.parse(JSON.parse((publishedDraft.content as { text: string }[])[0]!.text));
      assert.ok(publication.candidate);
      const bodyFile = join(checkout, "reviewed-body.md");
      writeFileSync(bodyFile, publication.candidate.body);
      const create = [
        "api", "repos/owner/repo/pulls", "-f", "head=feature", "-f", `base=${createsOnRequestedBase ? advertisedBase : "main"}`,
        "-f", `title=${publication.candidate.title}`, "-F", `body=@${bodyFile}`,
      ];
      const repoSlot = /Pass repoSlot (repo-\d+) to get_pull_request_policy before creation/.exec(delivered.payload);
      assert.equal(repoSlot?.[1], scope.repoSlot);
      const policy = await github.readPolicy(instructions[1]!, publisher, repoSlot?.[1]);
      const url = await github.gh([...create, ...(policy.alwaysDraftPr ? [instructions[2]!, instructions[3]!] : []), "--jq", ".html_url"]);
      assert.deepEqual(github.operations, [
        { kind: "policy", alwaysDraftPr: true },
        { kind: "gh", args: [...create, "-F", "draft=true", "--jq", ".html_url"] },
      ]);
      const created = JSON.parse(await github.gh(["pr", "view", url]));
      assert.partialDeepStrictEqual(created, { ...candidate, isDraft: true, state: "OPEN" });
      if (failure === "content") await github.gh(["pr", "edit", url, "--body", "An unreviewed change."]);
      const observed = JSON.parse(await github.gh(["pr", "view", url]));
      const snapshot = { ...observed, headRefOid: h.full(h.head.sha), headRefName: "feature",
        headRepository: { nameWithOwner: failure === "source" ? "fork/repo" : "owner/repo" },
        repository: { defaultBranchRef: { name: "main" } } };
      if (failure === "readback-unavailable") githubReadback.fail();
      else githubReadback.write(failure === "closed" ? { ...snapshot, state: "CLOSED" } : snapshot);
      h.adoptPr({ number: created.number, key: `owner/repo#${created.number}`, url: `https://github.com/owner/repo/pull/${created.number}` });
      const earlierReadback = failure === "prior-turn" ? t.mock.method(h.manager.pullRequestWriting, "readback", async () => {
        h.reportWorking();
        return { kind: "failed" as const, detail: "The prior turn published the wrong content." };
      }) : null;
      const attemptId = waitingActionAttemptId(h, runId);
      const readCount = () => githubReadback.calls().filter(call => call.startsWith("api graphql")).length;
      const readsBefore = readCount();
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
      if (failure === "readback-unavailable") {
        assert.equal(readCount(), readsBefore + 1, "publication read-back must have been attempted");
        assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
        assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
        assert.deepEqual(h.store.listSubmissions(runId).map(item => item.id), [submission.id]);
        githubReadback.write(snapshot);
        await h.manager.sweepSessionActions(SETTLED());
        assert.equal(readCount(), readsBefore + 2);
        assert.equal(h.injected.length, 1);
        assert.equal(h.store.latestSubmission(runId)?.parentSubmissionId, submission.id);
      }
      if (earlierReadback) {
        assert.equal(earlierReadback.mock.callCount(), 1);
        assert.notEqual(h.store.getAttempt(waitingActionAttemptId(h, runId))?.state, "error");
        earlierReadback.mock.restore();
        h.reportIdle();
        await h.manager.sweepSessionActions(SETTLED());
      }
      if (requestedBase) {
        assert.ok(checkedBases.length >= 2, "capture and settlement should check for unpublished work");
        assert.ok(checkedBases.every(base => base === requestedBase), JSON.stringify(checkedBases));
      } else if (taskIntent && !failure) {
        assert.equal(advertisedBase, undefined);
        assert.ok(checkedBases.length >= 2, "capture and settlement should check for unpublished work");
        assert.ok(checkedBases.every(base => base === undefined), JSON.stringify(checkedBases));
      }
      const attempt = h.store.getAttempt(attemptId)!;
      if (!failure || createsOnRequestedBase || failure === "prior-turn" || failure === "readback-unavailable") {
        await waitFor(() => h.store.getRun(runId)?.status === "completed", "the matching Pull Request action did not advance");
        assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
      } else {
        assert.equal(h.store.getRun(runId)?.status, "blocked");
        assert.equal(attempt.state, "error");
        const reason = failure === "source" ? /could not confirm the reviewed repository, source branch, and head/
          : failure === "content" ? /published title or body differs from the reviewed pull request draft/
          : failure === "closed" ? /The reviewed pull request is closed/
          : /could not confirm the intended base/;
        assert.match(attempt.error!, reason);
        assert.equal(h.store.listSubmissions(runId).length, 1);
      }
    } finally {
      await github.setPolicy(false);
    }
  });
}

test("the Pull Request action blocks before GitHub read-back if its reviewed writing pin is missing", async t => {
  const checkout = tempDir("pr-action-missing-pin-");
  allowFixtureCheckout(t, checkout);
  const github = fakeGithubReadback(t);
  const h = await harness("writing-pr-action-missing-pin", { pullRequest: true, checkout });
  try {
    preview(true);
    changeWriting("Use Customer impact.");
    const candidate = { title: "fix(api): retain the reviewed title", body: "## Customer impact" };
    await stageReviewedCandidate(h, candidate);
    const runId = await runToAction(h);
    const parent = h.store.latestSubmission(runId)!;
    assert.deepEqual(WorkflowContextSnapshotSchema.parse(parent.context).pullRequestDraft?.candidate, candidate);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "session_action" && d.state === "delivered"),
      "the publisher did not receive the reviewed candidate");
    const attemptId = waitingActionAttemptId(h, runId);
    assert.equal(h.store.readRunPullRequestDraft(h.store.getRun(runId)!.bindingId, runId)?.repoSlot, "repo-01");
    openDb().prepare("DELETE FROM workflow_pull_request_drafts WHERE run_id = ?").run(runId);
    h.adoptPr({});
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    const blocked = h.store.getAttempt(attemptId)!;
    assert.equal(blocked.state, "error");
    assert.match(blocked.error!, /reviewed pull request writing pin is missing/i);
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    assert.equal(h.store.listSubmissions(runId).length, 1);
    assert.deepEqual(github.calls(), []);
  } finally {
    changeWriting(null);
    preview(false);
    await h.stop();
  }
});

test("legacy Inspector requires the live stacked base even without a writing pin", async t => {
  const h = await harness("legacy-inspector-stacked-base", { actions: [], inspector: true });
  t.after(() => h.stop());
  const task = { id: "legacy-stack", kind: "ship", status: "running", repoRoot: "/repo", worktreePath: "/repo", extraRepos: [],
    stackParentTaskId: "legacy-parent-task", stackBaseBranch: "feature/parent",
    stackPrUrl: "https://github.com/owner/repo/pull/918", intent: "Ship the child change." } as unknown as Task;
  t.mock.method(h.registry, "taskForSession", () => task);
  const head = h.full(h.head.sha);
  h.captureHead.sha = head;
  const binding = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(binding.ok, JSON.stringify(binding));
  const submitted = await h.manager.submit(binding.value.id, { requestId: "legacy-stacked-base" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const { id: runId } = submitted.value.run;
  const reviewed = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
  assert.equal(reviewed.pullRequestDraft, undefined);
  assert.deepEqual(reviewed.pullRequestBase, { kind: "stacked", parentTaskId: "legacy-parent-task" });
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_pr", "missing legacy Inspector gate");

  const number = 93;
  const key = `owner/repo#${number}`;
  const now = Date.now();
  await observeCleanInspectorReview(h, number, head, now, false);
  updateInspectorPr(key, { baseRefName: "main", observedDefaultBranch: "main" }, now + 1);
  await observeCleanInspectorReview(h, number, head, now + 1);
  await waitFor(() => h.store.listEvents(runId).some(event => event.kind === "pull_request_readback_unverified"
    && /could not confirm the reviewed pull request base/.test(JSON.stringify(event.payload))), "Inspector accepted the wrong base");
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

  updateInspectorPr(key, { baseRefName: "feature/parent" }, now + 2);
  await observeCleanInspectorReview(h, number, head, now + 2);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "Inspector did not accept the live parent branch");
});

test("legacy Inspector blocks a wrong-source or retargeted PR and settles only after the reviewed draft matches", async t => {
  const checkout = tempDir("legacy-reviewed-checkout-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=feature");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "Reviewed work");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  const head = git("rev-parse", "HEAD");
  allowFixtureCheckout(t, checkout);
  const tree = git("rev-parse", "HEAD^{tree}");
  let duringTreeRead = () => {};
  const h = await harness("writing-legacy-inspector", {
    actions: [],
    inspector: true,
    inspectorMissingPrAction: "offer_prepare_pr",
    resumptionPolicy: "auto",
    probeEvidence: true, publicationEvidence: true,
    resolveCommitTree: async () => { duringTreeRead(); return tree; },
    checkout, repositoryHeadOid: head,
  });
  h.contentTree.oid = tree;
  const { write: writeReadback } = fakeGithubReadback(t);
  try {
    preview(true);
    changeWriting("Use ## Impact for the body.");
    const candidate = { title: "fix(skills): keep the Inspector draft", body: "## Impact\n\nReviewed by the workflow." };
    const { binding, session, scope } = await stageReviewedCandidate(h, candidate);
    const submitted = await h.manager.submit(binding.id, { requestId: "inspect-pinned-writing" });
    assert.ok(submitted.ok, JSON.stringify(submitted));
    const runId = submitted.value.run.id;
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_pr", "missing legacy Inspector gate");
    const handoff = await h.manager.preparePr(runId, "prepare-reviewed-writing");
    assert.ok(handoff.ok, JSON.stringify(handoff));
    await waitFor(() => h.store.listDeliveries(runId).some(item => item.kind === "pr_handoff" && item.state === "delivered"),
      "the legacy PR handoff was not delivered");
    assert.deepEqual((await h.manager.pullRequestWriting.read(session, { ...scope, operation: "publish" })).candidate, candidate);

    const number = 71;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const remote = { state: "OPEN", headRefOid: head, headRefName: "feature", headRepository: { nameWithOwner: "owner/repo" },
      baseRefName: "main", repository: { defaultBranchRef: { name: "main" } }, ...candidate };
    writeReadback(remote);
    const fixture = await prCreationFixture(h.registry, checkout, { workflows: h.manager, port });
    t.after(() => fixture.close());
    const signed = await fixture.connect(signedWorkflowLocator(t, h));
    const verified = await signed.callTool({ name: "get_pull_request_writing", arguments: {
      ...scope, operation: "publish", pullRequestUrl: url,
    } });
    assert.notEqual(verified.isError, true, JSON.stringify(verified));
    assert.equal(getInspectorPr(`owner/repo#${number}`)?.baseRefName, "main");
    writeReadback({ ...remote, headRefName: "different-branch" });
    await observeCleanInspectorReview(h, number, head, Date.now());
    await waitFor(() => h.store.getRun(runId)?.inspectorPrKey === `owner/repo#${number}`, "Inspector did not pin the adopted PR");
    h.runActionTurn();
    await h.manager.sweepResumptions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_inspector", "the legacy handoff did not settle");
    const mismatch = (reason: RegExp) => h.store.listEvents(runId).find(event => event.kind === "pull_request_readback_unverified"
      && reason.test(JSON.stringify(event.payload)));
    await observeCleanInspectorReview(h, number, head, Date.now() + 1);
    await waitFor(() => !!mismatch(/could not confirm the reviewed repository, source branch, and head/),
      "the legacy Inspector did not reject the different source branch");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    writeReadback({ ...remote, baseRefName: "release" });
    await observeCleanInspectorReview(h, number, head, Date.now() + 2);
    await waitFor(() => !!mismatch(/could not confirm the intended base/), "the legacy Inspector did not reject the retargeted PR");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    writeReadback({ ...remote, title: "fix(skills): change after review" });
    await observeCleanInspectorReview(h, number, head, Date.now() + 3);
    await waitFor(() => !!mismatch(/published title or body differs from the reviewed pull request draft/),
      "the legacy Inspector did not record the read-back mismatch");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    writeReadback(remote);
    duringTreeRead = () => {
      duringTreeRead = () => {};
      updateInspectorPr(`owner/repo#${number}`, { baseRefName: "release" }, Date.now() + 5);
      writeReadback({ ...remote, baseRefName: "release" });
    };
    await observeCleanInspectorReview(h, number, head, Date.now() + 4);
    await waitFor(() => !!mismatch(/base changed during readback verification/), "the review completed using a stale base");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    writeReadback(remote);
    updateInspectorPr(`owner/repo#${number}`, { baseRefName: "main" }, Date.now() + 6);
    const changedHead = h.full("head-changed-during-readback");
    duringTreeRead = () => {
      duringTreeRead = () => {};
      updateInspectorPr(`owner/repo#${number}`, { observedHeadSha: changedHead, observedAt: Date.now() + 7 }, Date.now() + 7);
    };
    await observeCleanInspectorReview(h, number, head, Date.now() + 6);
    await waitFor(() => !!mismatch(/head changed during readback verification/), "the review completed using a stale head");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    await observeCleanInspectorReview(h, number, head, Date.now() + 8);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the matching legacy Inspector gate did not advance");
    assert.equal(h.store.listSubmissions(runId).length, 1);
  } finally {
    changeWriting(null);
    preview(false);
    await h.stop();
  }
});

test("the publication contract uses REST create and matching URL edit without changing draft state", () => {
  const checkout = tempDir("pr-command-fixture-");
  const calls = join(checkout, "calls");
  const url = "https://github.com/fixture/repo/pull/2";
  writeFileSync(join(checkout, "git"), `#!/bin/sh
case "$1" in
  remote) printf '%s\n' 'git@github.com:fixture/repo.git' ;;
  branch) printf '%s\n' 'fixture-topic' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(checkout, "gh"), `#!/bin/sh
printf '%s\n' "$@" > "$MC_PR_TEST_CALLS"
printf '%s\n' '${url}'
`, { mode: 0o755 });
  writeFileSync(join(checkout, "body.md"), "## Impact\n\nUses the selected writing instructions.");
  const contract = readFileSync(new URL("../skills/pull-request/PUBLICATION.md", import.meta.url), "utf8");
  const create = /^repo=.*--jq \.html_url$/m.exec(contract)?.[0];
  const edit = /^\x60(gh pr edit <url> .*)\x60\./m.exec(contract)?.[1];
  assert.ok(create && edit);
  const title = "fix(skills)!: preserve the reviewed draft";
  const command = (line: string) => execFileSync("/bin/sh", ["-c", line
    .replace("<base>", "stack-parent").replace("<title>", title).replace("<body-file>", "body.md").replace("<url>", url)], {
    cwd: checkout, encoding: "utf8",
    env: { ...process.env, PATH: `${checkout}:${process.env.PATH}`, MC_PR_TEST_CALLS: calls },
  }).trim();
  for (const draft of [false, true]) {
    assert.equal(command(draft ? create.replace("--jq", "-F draft=true --jq") : create), url);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
      "api", "repos/fixture/repo/pulls", "-f", "head=fixture-topic", "-f", "base=stack-parent",
      "-f", `title=${title}`, "-F", "body=@body.md", ...(draft ? ["-F", "draft=true"] : []), "--jq", ".html_url",
    ]);
  }
  assert.equal(command(edit), url);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"),
    ["pr", "edit", url, "--title", title, "--body-file", "body.md"]);
});
