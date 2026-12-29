import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";
import { captureReviewSnapshot } from "../src/server/git/review-snapshot.ts";
import { verifyInitialPublication, verifyInspectorHead, verifyPostReviewRepairProof,
  type PostReviewRepairProofInput } from "../src/server/workflows/post-review-repair.ts";
import { unreviewedPushNote } from "../src/shared/pull-request-writing.ts";

function fixture() {
  const checkout = tempDir("opening-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.com", "-c", "rerere.enabled=false", ...args], { encoding: "utf8" }).trim();
  const write = (path: string, value: string) => writeFileSync(join(checkout, path), value + "\n");
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  write("app", "base");
  const base = commit("Base");
  git("switch", "-qc", "feature");
  write("app", "reviewed");
  const proof = (reviewedTreeOid: string): PostReviewRepairProofInput => {
    const headSha = git("rev-parse", "HEAD");
    const headTreeOid = git("rev-parse", "HEAD^{tree}");
    const key = "owner/repo#17";
    return {
      expectedPrKey: key, expectedRepository: "owner/repo", expectedHeadSha: headSha, expectedBase: { kind: "default" },
      expectedBaseRefName: "main", expectedPublishedTreeOid: headTreeOid, reviewedTreeOid,
      actionDeliveredAt: 1000, minimumObservedAt: 1000, observedAt: 4000,
      pr: { key, headSha, headTreeOid, headRefName: "feature", headRepository: "owner/repo",
        baseRefName: "main", defaultBranch: "main", baseSha: git("rev-parse", "main"),
        state: "OPEN", createdAt: 3000, checks: "passing" },
      refUpdates: [{ id: 1, ref: "refs/heads/feature", before: "0".repeat(40), after: headSha,
        changedAt: 2000, activityType: "branch_creation" }],
      commits: new Map([[headSha, { oid: headSha, treeOid: headTreeOid, ciFailures: [] }]]),
      inspectorTriggers: [],
    };
  };
  return { checkout, git, write, commit, base, proof };
}

for (const conflict of [false, true]) test(conflict
  ? "opening merge of main with a conflict accepts a private review snapshot equivalent and discloses the resolution"
  : "clean opening merge of main accepts committed review ancestry and discloses the main file", async () => {
  const { checkout, git, write, commit, proof } = fixture();
  const snapshot = conflict ? await captureReviewSnapshot(checkout) : null;
  const reviewed = commit("Package reviewed files");
  if (snapshot) assert.notEqual(reviewed, snapshot.commitOid);
  const review = { checkout, head: snapshot?.headOid ?? reviewed };
  const reviewedTree = snapshot?.treeOid ?? git("rev-parse", "HEAD^{tree}");
  git("switch", "-q", "main");
  write("new file", "main");
  if (conflict) write("app", "also edited by main");
  commit("Advance main");
  git("switch", "-q", "feature");
  if (conflict) {
    assert.throws(() => git("merge", "--no-edit", "main"), { status: 1 });
    assert.equal(git("diff", "--name-only", "--diff-filter=U"), "app");
    write("app", "resolved");
    commit("Resolve conflict");
  } else git("merge", "--no-edit", "main");

  const input = proof(reviewedTree);
  const result = await verifyInitialPublication(input, review);
  assert.equal(result.kind, "published");
  assert.deepEqual(result.openingChanges, { reviewedCommitOid: reviewed, openingTreeOid: input.pr.headTreeOid,
    mainMerge: { changedFiles: 1, conflicts: Number(conflict) } });
  const note = unreviewedPushNote(result.initialHeadSha, result.initialHeadSha, result.openingChanges);
  assert.match(note, /unreviewed by Personas.*merge of main.*1 file changed by main/);
  assert.ok(note.includes(conflict ? "1 file with conflict resolutions" : "0 files with conflict resolutions"));
  assert.equal(verifyInspectorHead(input, result.initialHeadSha, result.openingChanges).kind, "accepted");
  assert.equal(verifyInspectorHead(input, result.initialHeadSha).kind, "rejected");
  assert.equal(verifyPostReviewRepairProof(input).kind, "rejected", "downstream consumers retain exact opening proof");
  assert.equal((await verifyInitialPublication(input)).kind, "rejected", "no implicit opt-in");
  write("extra", "after the merge");
  commit("Another change before opening");
  const mixed = await verifyInitialPublication(proof(reviewedTree), review);
  assert.equal(mixed.kind, "published");
  assert.equal(mixed.openingChanges?.reviewedCommitOid, reviewed);
  assert.deepEqual(mixed.openingChanges?.mainMerge, result.openingChanges?.mainMerge);
  assert.match(unreviewedPushNote(mixed.initialHeadSha, mixed.initialHeadSha, mixed.openingChanges),
    /unreviewed by Personas.*merge of main/);
});

test("ordinary changes after review are allowed, but different PRs, unrelated histories and unproven snapshots are refused", async () => {
  const { checkout, git, write, commit, base, proof } = fixture();
  const head = commit("Review");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");
  const review = { checkout, head };
  const direct = await verifyInitialPublication(proof(reviewedTree), review);
  assert.equal(direct.kind, "published");
  assert.equal(direct.openingChanges, undefined);
  write("app", "edited");
  commit("Ordinary edit");
  const input = proof(reviewedTree);
  const result = await verifyInitialPublication(input, review);
  assert.equal(result.kind, "published");
  assert.equal(result.openingChanges?.reviewedCommitOid, head);
  assert.match(unreviewedPushNote(result.initialHeadSha, result.initialHeadSha, result.openingChanges), /unreviewed by Personas/);
  assert.equal((await verifyInitialPublication({ ...input, expectedPrKey: "owner/repo#18" }, review)).kind, "rejected");
  assert.equal((await verifyInitialPublication({ ...input, expectedRepository: "other/repo" }, review)).kind, "rejected");
  assert.equal((await verifyInitialPublication(input, { checkout, head: "f".repeat(40) })).kind, "rejected");

  git("switch", "-qc", "other", base);
  write("app", "unrelated change");
  commit("Wrong parent");
  write("app", "reviewed");
  commit("Same tree on another line of history");
  assert.equal((await verifyInitialPublication(proof(reviewedTree), review)).kind, "rejected", "matching files alone cannot prove ancestry");
  write("app", "other");
  commit("Unreviewed edit");
  const other = proof(reviewedTree);
  assert.equal((await verifyInitialPublication(other, review)).kind, "rejected", "reviewed commit is not an ancestor");
  assert.equal((await verifyInitialPublication(other, { checkout, head: base })).kind, "rejected", "wrong snapshot parent");
  git("switch", "--orphan", "unrelated", "-q");
  write("app", "reviewed");
  commit("Unrelated root with identical files");
  assert.equal((await verifyInitialPublication(proof(reviewedTree), review)).kind, "rejected");
  write("app", "unrelated root");
  commit("Unrelated root");
  assert.equal((await verifyInitialPublication(proof(reviewedTree), review)).kind, "rejected");
});

test("opening merge plus edits before, inside and after the merge retains counts even when main advances", async () => {
  const { checkout, git, write, commit, proof } = fixture();
  const head = commit("Review");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");
  write("before", "ordinary change");
  commit("Before merge");
  git("switch", "-q", "main");
  write("from-main", "main");
  commit("Main change");
  git("switch", "-q", "feature");
  git("merge", "--no-commit", "main");
  write("extra", "mixed into the merge");
  commit("Merge and add another change");
  write("after", "another change");
  commit("After merge");
  git("switch", "-q", "main");
  write("advance", "later");
  commit("Advance main again");
  git("switch", "-q", "feature");
  const input = proof(reviewedTree);
  const result = await verifyInitialPublication(input, { checkout, head });
  assert.equal(result.kind, "published");
  assert.deepEqual(result.openingChanges, { reviewedCommitOid: head, openingTreeOid: input.pr.headTreeOid,
    mainMerge: { changedFiles: 1, conflicts: 0 } });
  const missingBase = await verifyInitialPublication({ ...input, pr: { ...input.pr, baseSha: "9".repeat(40) } }, { checkout, head });
  assert.equal(missingBase.kind, "published");
  assert.deepEqual(missingBase.openingChanges, result.openingChanges, "the local main history still identifies the merge");
});

test("opening merge retains both counts when GitHub main advances beyond the last fetch", async () => {
  const { checkout, git, write, commit, proof } = fixture();
  const head = commit("Review");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");
  const remote = tempDir("opening-remote-");
  git("clone", "--quiet", "--no-local", "--branch", "main", checkout, remote);
  const upstream = (...args: string[]) => git("-C", remote, ...args);
  writeFileSync(join(remote, "from-main"), "new file\n");
  writeFileSync(join(remote, "app"), "changed upstream\n");
  upstream("add", ".");
  upstream("commit", "-qm", "Main change");
  git("remote", "add", "origin", remote);
  git("fetch", "-q", "origin", "main");
  const merged = git("rev-parse", "origin/main");
  assert.notEqual(git("rev-parse", "main"), merged, "local main lags origin/main");
  assert.throws(() => git("merge", "--no-edit", "origin/main"), { status: 1 });
  write("app", "resolved");
  commit("Resolve conflict");
  writeFileSync(join(remote, "unfetched"), "later\n");
  upstream("add", ".");
  upstream("commit", "-qm", "Advance main after the last fetch");
  const baseSha = upstream("rev-parse", "HEAD");
  const input = proof(reviewedTree);
  const result = await verifyInitialPublication({ ...input, pr: { ...input.pr, baseSha } }, { checkout, head });
  assert.equal(result.kind, "published");
  assert.deepEqual(result.openingChanges?.mainMerge, { changedFiles: 1, conflicts: 1 });
  assert.match(unreviewedPushNote(result.initialHeadSha, result.initialHeadSha, result.openingChanges),
    /unreviewed by Personas.*merge of main included 1 file changed by main and 1 file with conflict resolutions/);
  assert.equal(git("rev-parse", "origin/main"), merged, "merge reporting must not fetch or update the checkout");
  assert.throws(() => git("rev-parse", "--verify", "--quiet", baseSha + "^{commit}"), { status: 1 });
});

test("opening merge counts follow main's first parents when both branches merge the same side commit", async () => {
  const { checkout, git, write, commit, base, proof } = fixture();
  const head = commit("Review");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");
  git("switch", "-qc", "side", base);
  write("side-a", "one");
  write("side-b", "two");
  commit("Side changes");
  git("switch", "-q", "main");
  write("from-main", "main");
  commit("Main change");
  git("switch", "-q", "feature");
  git("merge", "--no-edit", "main");
  git("merge", "--no-edit", "side");
  git("switch", "-q", "main");
  git("merge", "--no-edit", "side");
  git("switch", "-q", "feature");

  const result = await verifyInitialPublication(proof(reviewedTree), { checkout, head });
  assert.equal(result.kind, "published");
  assert.deepEqual(result.openingChanges?.mainMerge, { changedFiles: 1, conflicts: 0 });
});

test("opening merge of another branch is never labeled main on the strength of its message", async () => {
  const { checkout, git, write, commit, base, proof } = fixture();
  const head = commit("Review");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");
  git("switch", "-qc", "side", base);
  write("side", "unrelated");
  const side = commit("Side branch");
  git("switch", "-q", "feature");
  git("merge", "-qm", "Merge main", "side");
  const input = proof(reviewedTree);
  const result = await verifyInitialPublication({ ...input, pr: { ...input.pr, baseSha: "9".repeat(40) } }, { checkout, head });
  assert.equal(result.kind, "published");
  assert.equal(result.openingChanges?.reviewedCommitOid, head);
  assert.equal(result.openingChanges?.mainMerge, undefined);
  git("update-ref", "refs/remotes/origin/main", side);
  const knownBase = await verifyInitialPublication(input, { checkout, head });
  assert.equal(knownBase.kind, "published");
  assert.equal(knownBase.openingChanges?.mainMerge, undefined, "cached refs cannot override known GitHub history");
});
