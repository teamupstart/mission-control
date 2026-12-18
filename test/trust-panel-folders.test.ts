// Settings > Trust's trusted folders (`trusted-folders` preview, phase 3 of
// docs/plans/trusted-folders/): the arithmetic that draws a folder entry as a folder row instead
// of a repository, marks each covered repository's cells as its own, the folder's or off, groups
// the add pane under each indexed directory, and says what stopping trust in a folder costs.
//
// What is at stake: a folder entry covers every repository beneath it through the shared
// matcher, so a matrix that compared paths exactly would draw the folder as a repository and
// the repositories it covers as untrusted candidates - inviting the operator to grant them a
// second time and hiding that YOLO on one of them is already reviewed. The pure helpers carry
// that, so they are driven directly; the markup is checked with `renderToStaticMarkup`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import type { TrustedFolderView } from "../src/shared/trusted-folders.ts";
import {
  ForemanConfigSchema,
  InspectorConfigSchema,
  ShippingConfigSchema,
} from "../src/shared/protocol.ts";
import { DEFAULT_WORKFLOW_CONFIG } from "../src/shared/workflow.ts";
import {
  FolderMatrixRow,
  FolderRevokeConfirm,
  TrustPanel,
} from "../src/web/components/TrustPanel.tsx";
import { WorkflowSettingsPanel } from "../src/web/components/WorkflowSettingsPanel.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import {
  addGroups,
  addRepositoriesPatch,
  allMatrixRows,
  candidateRepos,
  grantPatch,
  arrivalBatches,
  arrivalTimes,
  markArrivalsSeenInBatches,
  visibleMatrixRows,
  shownArrivals,
  checkExecutionGrants,
  checksArmedReading,
  coverage,
  folderCheckExecutionGrants,
  folderRevokeImpact,
  fullyCoveredBy,
  typedPathIsFolder,
  mergeBlindSpots,
  planBatchAdd,
  sameRepoPath,
  trustMatrix,
  trustRows,
  type TrustLists,
  type TrustMatrixRow,
} from "../src/web/lib/trust.ts";
import type { ForemanState } from "../src/web/useForeman.ts";
import type { InspectorState } from "../src/web/useInspector.ts";
import type { ShippingState } from "../src/web/useShipping.ts";
import type { WorkflowSettingsState } from "../src/web/useWorkflowSettings.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const CODE = "/Users/dev/code";

function lists(over: Partial<TrustLists> = {}): TrustLists {
  return { foreman: [], workflows: [], inspector: [], shipping: [], staged: [], ...over };
}

/** A folder trusted through the routes: all three grants, every covered repository listed. */
function folder(path: string, covered: string[], over: Partial<TrustedFolderView> = {}): TrustedFolderView {
  return {
    path,
    displayPath: path.replace("/Users/dev", "~"),
    resolvedNow: path,
    drift: false,
    grants: { foreman: true, workflows: true, inspector: true },
    indexed: true,
    coveredRepos: covered.map((p) => ({ path: p, firstSeenAt: null })),
    unsafe: false,
    ...over,
  };
}

/** The three lists hold the folder entry, as `POST /api/trust/folders` leaves them. */
const trustedCode = (extra: Partial<TrustLists> = {}): TrustLists => lists({
  foreman: [CODE, ...(extra.foreman ?? [])],
  workflows: [CODE, ...(extra.workflows ?? [])],
  inspector: [CODE, ...(extra.inspector ?? [])],
  shipping: extra.shipping ?? [],
  staged: extra.staged ?? [],
});

// ---- the matrix --------------------------------------------------------------------------

test("with no trusted folder the matrix is today's rows, every cell its own or off", () => {
  const l = lists({ foreman: ["/a"], inspector: ["/a"], shipping: ["/b"], staged: ["/c"] });
  const matrix = trustMatrix(l, []);
  assert.deepEqual(matrix.folders, []);
  assert.deepEqual(
    matrix.rows.map(({ repo, foreman, workflows, inspector, merge }) => ({ repo, foreman, workflows, inspector, merge })),
    trustRows(l),
  );
  assert.deepEqual(matrix.rows[0]!.source, { foreman: "own", workflows: "off", inspector: "own", merge: "off" });
  assert.ok(matrix.rows.every((r) => r.folder === null));
});

test("a folder entry is drawn as its folder row, never as a repository", () => {
  const api = `${CODE}/api`;
  const matrix = trustMatrix(trustedCode(), [folder(CODE, [api])]);
  assert.deepEqual(matrix.rows, []);
  assert.equal(matrix.folders.length, 1);
  assert.deepEqual(matrix.folders[0]!.rows.map((r) => r.repo), [api]);
  // A trailing slash on the stored entry is the same entry.
  const slashed = trustMatrix(lists({ foreman: [`${CODE}/`] }), [folder(CODE, [])]);
  assert.deepEqual(slashed.rows, []);
});

test("a covered repository's cells say which grants are the folder's and which are its own", () => {
  const api = `${CODE}/api`;
  const web = `${CODE}/web`;
  // `web` holds its own Inspector grant and YOLO merges as well as the folder's three.
  const matrix = trustMatrix(
    trustedCode({ inspector: [web], shipping: [web] }),
    [folder(CODE, [api, web])],
  );
  const [apiRow, webRow] = matrix.folders[0]!.rows;
  assert.deepEqual(apiRow!.source, { foreman: "folder", workflows: "folder", inspector: "folder", merge: "off" });
  assert.deepEqual(webRow!.source, { foreman: "folder", workflows: "folder", inspector: "own", merge: "own" });
  // The inherited booleans are the effective grants.
  assert.deepEqual(
    { foreman: apiRow!.foreman, workflows: apiRow!.workflows, inspector: apiRow!.inspector, merge: apiRow!.merge },
    { foreman: true, workflows: true, inspector: true, merge: false },
  );
  assert.equal(webRow!.folder, CODE);
  // Nothing recorded as an arrival, so neither row is new.
  assert.equal(apiRow!.isNew, false);
  assert.equal(webRow!.isNew, false);
});

// ---- new arrivals ------------------------------------------------------------------------

/** `folder`, with a recorded first-seen time for some of its covered repositories. */
function folderSeen(path: string, covered: Record<string, number | null>): TrustedFolderView {
  return folder(path, [], {
    coveredRepos: Object.entries(covered).map(([p, firstSeenAt]) => ({ path: p, firstSeenAt })),
  });
}

test("a covered repository is new while it is an arrival not yet marked seen, whatever its time", () => {
  const api = `${CODE}/api`;
  const web = `${CODE}/web`;
  const cli = `${CODE}/cli`;
  // The daemon serves a time only for an unseen arrival: `api` was there, or has been marked seen.
  const code = folderSeen(CODE, { [api]: null, [web]: 2_000, [cli]: 1_000 });
  const rows = trustMatrix(trustedCode(), [code]).folders[0]!.rows;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.repo, r.isNew])), { [api]: false, [cli]: true, [web]: true });
  // The row keeps the shape phase 3 gave it: the time is read from the view, not stored on it.
  assert.deepEqual(Object.keys(rows[0]!).sort(), ["folder", "foreman", "inspector", "isNew", "merge", "repo", "source", "workflows"]);
  assert.deepEqual([...arrivalTimes([code])], [[web, 2_000], [cli, 1_000]]);
});

test("a repository outside every trusted folder is never new, whatever it carries", () => {
  // Own grants only, no folder: a top-level row, which the tag never reaches.
  const matrix = trustMatrix(lists({ foreman: ["/elsewhere/repo"] }), [folderSeen(CODE, {})]);
  assert.equal(matrix.rows[0]!.isNew, false);
});

test("a repository nested folders both list is one row with one time", () => {
  const cli = `${CODE}/tools/cli`;
  const tools = `${CODE}/tools`;
  const matrix = trustMatrix(
    lists({ foreman: [CODE, tools], workflows: [CODE, tools], inspector: [CODE, tools] }),
    [folderSeen(CODE, { [cli]: 5 }), folderSeen(tools, { [cli]: 5 })],
  );
  const rows = allMatrixRows(matrix).filter((r) => r.repo === cli);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.folder, tools);
  assert.equal(rows[0]!.isNew, true);
});

test("Mark seen sends the scanner's key for an arrival whose own grant is stored with a trailing slash", () => {
  // The record is keyed by the scanner's spelling. A row can carry a stored grant's spelling.
  const code = folderSeen(CODE, { [`${CODE}/a`]: 300 });
  const l = lists({ foreman: [CODE, `${CODE}/a/`], workflows: [CODE], inspector: [CODE] });
  const rows = allMatrixRows(trustMatrix(l, [code]));
  assert.ok(rows.some((row) => row.repo === `${CODE}/a/` && row.isNew), "the row carries the stored spelling, tagged");
  assert.deepEqual(shownArrivals(rows, [code]), [{ path: `${CODE}/a`, firstSeenAt: 300 }]);
});

test("Mark seen sends exactly the arrivals on screen, each with the time it is drawn with", () => {
  const code = folderSeen(CODE, { [`${CODE}/a`]: 300, [`${CODE}/b`]: 700, [`${CODE}/c`]: null });
  const other = folderSeen("/Users/dev/work", { "/Users/dev/work/d": 900 });
  const l = lists({
    foreman: [CODE, "/Users/dev/work"], workflows: [CODE, "/Users/dev/work"], inspector: [CODE, "/Users/dev/work"],
  });
  // Every tag shown, in every folder, and each by its own time: never a watermark that would also
  // clear an earlier arrival the pane is not showing (one out of the index, say).
  assert.deepEqual(
    shownArrivals(allMatrixRows(trustMatrix(l, [code, other])), [code, other]).sort((x, y) => x.path.localeCompare(y.path)),
    [
      { path: `${CODE}/a`, firstSeenAt: 300 },
      { path: `${CODE}/b`, firstSeenAt: 700 },
      { path: "/Users/dev/work/d", firstSeenAt: 900 },
    ],
  );
  const none = [folderSeen(CODE, { [`${CODE}/c`]: null })];
  assert.deepEqual(shownArrivals(allMatrixRows(trustMatrix(l, none)), none), []);
  assert.deepEqual(shownArrivals([], [code]), []);
});

test("Mark seen sends more arrivals than one request takes as batches the daemon accepts, in order", () => {
  const arrivals = Array.from({ length: 20_001 }, (_, i) => ({ path: `${CODE}/r${i}`, firstSeenAt: i }));
  const batches = arrivalBatches(arrivals);
  assert.deepEqual(batches.map((b) => b.length), [10_000, 10_000, 1]);
  assert.deepEqual(batches.flat(), arrivals);
  assert.deepEqual(arrivalBatches(arrivals.slice(0, 10_000)).map((b) => b.length), [10_000]);
  assert.deepEqual(arrivalBatches([]), []);
});

test("Mark seen's requests go out one batch at a time, in order, and stop at the first refusal", async () => {
  const arrivals = Array.from({ length: 25_001 }, (_, i) => ({ path: `${CODE}/r${i}`, firstSeenAt: i }));
  const sent: { first: number; size: number }[] = [];
  let inFlight = 0;
  const answer = (fail: number | null) => async (batch: typeof arrivals) => {
    // Never two at once: each batch waits for the one before it.
    inFlight += 1;
    assert.equal(inFlight, 1);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    sent.push({ first: batch[0]!.firstSeenAt, size: batch.length });
    return sent.length === fail ? { ok: false as const, error: "database or disk is full" } : { ok: true as const };
  };

  assert.deepEqual(await markArrivalsSeenInBatches(arrivals, answer(null)), { ok: true });
  assert.deepEqual(sent, [{ first: 0, size: 10_000 }, { first: 10_000, size: 10_000 }, { first: 20_000, size: 5_001 }]);

  // The second batch is refused: the third is never sent, and the refusal is the answer.
  sent.length = 0;
  assert.deepEqual(await markArrivalsSeenInBatches(arrivals, answer(2)), { ok: false, error: "database or disk is full" });
  assert.deepEqual(sent, [{ first: 0, size: 10_000 }, { first: 10_000, size: 10_000 }]);
});

test("a repository with grants of its own inside a folder is nested, even when the index missed it", () => {
  const hidden = `${CODE}/tools/cli`;
  const matrix = trustMatrix(trustedCode({ shipping: [hidden] }), [folder(CODE, [])]);
  assert.deepEqual(matrix.rows, []);
  assert.deepEqual(matrix.folders[0]!.rows.map((r) => r.repo), [hidden]);
  assert.equal(matrix.folders[0]!.rows[0]!.source.merge, "own");
});

test("a repository sits under the deepest trusted folder, and takes grants from every one", () => {
  const tools = `${CODE}/tools`;
  const cli = `${tools}/cli`;
  // The inner folder is in the Foreman list only; the outer one grants all three.
  const outer = folder(CODE, [cli]);
  const inner = folder(tools, [cli], { grants: { foreman: true, workflows: false, inspector: false } });
  assert.equal(coverage(cli, [outer, inner])?.path, tools);
  const matrix = trustMatrix(lists({ foreman: [CODE, tools], workflows: [CODE], inspector: [CODE] }), [outer, inner]);
  const byPath = new Map(matrix.folders.map((f) => [f.folder.path, f.rows.map((r) => r.repo)]));
  assert.deepEqual(byPath.get(tools), [cli]);
  assert.deepEqual(byPath.get(CODE), []);
  const row = matrix.folders.find((f) => f.folder.path === tools)!.rows[0]!;
  assert.deepEqual(row.source, { foreman: "folder", workflows: "folder", inspector: "folder", merge: "off" });
});

test("an own entry stored with a trailing slash and its indexed path are one row, not two", () => {
  const api = `${CODE}/api`;
  const matrix = trustMatrix(trustedCode({ shipping: [`${api}/`] }), [folder(CODE, [api])]);
  const rows = matrix.folders[0]!.rows;
  assert.equal(rows.length, 1);
  // The row keeps the stored spelling, which is what revoking the own entry filters out.
  assert.equal(rows[0]!.repo, `${api}/`);
  assert.deepEqual(rows[0]!.source, { foreman: "folder", workflows: "folder", inspector: "folder", merge: "own" });
  assert.deepEqual(matrix.rows, []);
});

test("spellings of one path across lists are one row holding every grant any of them holds", () => {
  const api = `${CODE}/api`;
  // Foreman, Workflows and GitHub Inspector name `api`; Shipping names `api/`.
  const spelled = lists({ foreman: [api], workflows: [api], inspector: [api], shipping: [`${api}/`] });
  // Any trusted folder turns normalization on, even one that does not cover `api`.
  const other = folder("/Users/dev/elsewhere", []);
  const matrix = trustMatrix({ ...spelled, foreman: [...spelled.foreman, other.path] }, [other]);
  assert.equal(matrix.rows.length, 1);
  assert.deepEqual(matrix.rows[0]!.source, { foreman: "own", workflows: "own", inspector: "own", merge: "own" });
  // Reviewed through its own Inspector grant, YOLO there is no blind spot.
  assert.deepEqual(mergeBlindSpots(allMatrixRows(matrix), true), []);
  assert.ok(sameRepoPath(matrix.rows[0]!.repo, `${api}/`));
  // With no trusted folder, the rows are today's: one per stored spelling.
  assert.equal(trustMatrix(spelled, []).rows.length, 2);
});

test("a repository outside every folder stays a top-level row", () => {
  const other = "/Users/dev/elsewhere/app";
  const matrix = trustMatrix(trustedCode({ foreman: [other] }), [folder(CODE, [])]);
  assert.deepEqual(matrix.rows.map((r) => r.repo), [other]);
  // `/Users/dev/code-archive` shares a prefix with the folder but not a path boundary.
  assert.equal(coverage("/Users/dev/code-archive/x", [folder(CODE, [])]), null);
});

// ---- the amber rules ---------------------------------------------------------------------

test("YOLO on a repository whose folder grants GitHub Inspector is not a blind spot", () => {
  const api = `${CODE}/api`;
  const matrix = trustMatrix(trustedCode({ shipping: [api] }), [folder(CODE, [api])]);
  assert.deepEqual(mergeBlindSpots(allMatrixRows(matrix), true), []);
  // A folder without the Inspector grant leaves the blind spot where it was.
  const partial = folder(CODE, [api], { grants: { foreman: true, workflows: true, inspector: false } });
  const trapped = trustMatrix(lists({ foreman: [CODE], workflows: [CODE], shipping: [api] }), [partial]);
  assert.deepEqual(mergeBlindSpots(allMatrixRows(trapped), true).map((r) => r.repo), [api]);
});

test("armed Commands reach folder-covered repositories, and the note names the folder", () => {
  const api = `${CODE}/api`;
  const own = "/Users/dev/elsewhere/app";
  const matrix = trustMatrix(trustedCode({ workflows: [own] }), [folder(CODE, [api])]);
  const rows = allMatrixRows(matrix);
  assert.deepEqual(checkExecutionGrants(rows, true).map((r) => r.repo).sort(), [api, own].sort());
  assert.deepEqual(folderCheckExecutionGrants(matrix.folders, true).map((f) => f.path), [CODE]);
  assert.deepEqual(folderCheckExecutionGrants(matrix.folders, false), []);
});

// ---- adding --------------------------------------------------------------------------------

test("a repository a folder covers is not a candidate to add", () => {
  const api = `${CODE}/api`;
  const other = "/Users/dev/elsewhere/app";
  assert.deepEqual(candidateRepos([api, other], [], [folder(CODE, [api])]), [other]);
  // Without folders the old rule holds.
  assert.deepEqual(candidateRepos([api, other], [api]), [other]);
});

test("a typed repository inside a trusted folder is already trusted by it", () => {
  const api = `${CODE}/api`;
  const plan = planBatchAdd([api], [{ ok: true, repoRoot: api }], new Set(), [folder(CODE, [api])]);
  assert.deepEqual(plan, { roots: [], refused: [0], errors: [`${api} is already trusted by ~/code.`] });
});

test("a typed path is a folder unless it is a repository root", () => {
  // No repository holds it.
  assert.equal(typedPathIsFolder({ ok: false, error: "not a git repository: ~/code", reason: "not-a-repository" }), true);
  // The code decides, not the sentence: reworded, it is still a folder; without the code, a
  // sentence that happens to read the same is the repository error it is.
  assert.equal(typedPathIsFolder({ ok: false, error: "No repository holds ~/code.", reason: "not-a-repository" }), true);
  assert.equal(typedPathIsFolder({ ok: false, error: "not a git repository: ~/code" }), false);
  // Inside another repository's work tree, such as ~/code under a dotfiles repository at home.
  assert.equal(typedPathIsFolder({ ok: true, repoRoot: "/Users/dev", path: "/Users/dev/code" }), true);
  // A work tree's top level, a linked worktree's included, resolves to its repository root.
  assert.equal(typedPathIsFolder({ ok: true, repoRoot: "/Users/dev/code/api", path: "/Users/dev/code/api" }), false);
  assert.equal(typedPathIsFolder({ ok: true, repoRoot: "/Users/dev/code/api", path: "/Users/dev/code/api/" }), false);
  // An older daemon sends no `path`: the repository, as before.
  assert.equal(typedPathIsFolder({ ok: true, repoRoot: "/r" }), false);
  // Any other refusal is the repository error it is.
  assert.equal(typedPathIsFolder({ ok: false, error: "Repository check did not finish. Try again." }), false);
});

test("the add pane groups repositories under the deepest indexed directory holding each", () => {
  const roots = [
    { path: "~/code", resolved: CODE },
    { path: "~/code/tools", resolved: `${CODE}/tools` },
  ];
  const api = `${CODE}/api`;
  const cli = `${CODE}/tools/cli`;
  const loose = "/opt/checkouts/thing";
  const repos = [api, cli, loose];
  const { groups, ungrouped } = addGroups(repos, roots, candidateRepos(repos, []), []);
  assert.deepEqual(groups.map((g) => [g.root.path, g.candidates]), [["~/code", [api]], ["~/code/tools", [cli]]]);
  assert.deepEqual(ungrouped, [loose]);
  assert.ok(groups.every((g) => g.folder === null && g.coveredBy === null));
});

test("a trusted directory's group lists its repositories as covered, and a child directory is covered by it", () => {
  const roots = [
    { path: "~/code", resolved: CODE },
    { path: "~/code/tools", resolved: `${CODE}/tools` },
  ];
  const api = `${CODE}/api`;
  const cli = `${CODE}/tools/cli`;
  const code = folder(CODE, [api, cli]);
  const repos = [api, cli];
  const { groups } = addGroups(repos, roots, candidateRepos(repos, [], [code]), [code]);
  const [outer, inner] = groups;
  assert.equal(outer!.folder?.path, CODE);
  assert.deepEqual(outer!.covered, [api]);
  assert.deepEqual(outer!.candidates, []);
  // The child directory's switch shows on, held by the folder above it.
  assert.equal(inner!.folder, null);
  assert.equal(inner!.coveredBy?.path, CODE);
  assert.deepEqual(inner!.covered, [cli]);
});

// ---- partial folder grants -------------------------------------------------------------------

/** `~/code/tools` trusted for Foreman only, as an entry stored before the folder routes could be. */
const TOOLS = `${CODE}/tools`;
const CLI = `${TOOLS}/cli`;
const foremanOnly = (covered: string[] = [CLI]) =>
  folder(TOOLS, covered, { grants: { foreman: true, workflows: false, inspector: false } });

test("a repository a folder only partly grants stays addable for the grants it lacks", () => {
  const inner = foremanOnly();
  assert.equal(fullyCoveredBy(CLI, [inner]), null);
  assert.deepEqual(candidateRepos([CLI], [], [inner]), [CLI]);
  // Typing it is an add, not "already trusted by".
  assert.deepEqual(planBatchAdd([CLI], [{ ok: true, repoRoot: CLI }], new Set(), [inner]).roots, [CLI]);
  // The add writes it into each default list as its own entry; the folder's entry stays in Foreman's.
  assert.deepEqual(addRepositoriesPatch([CLI], lists({ foreman: [TOOLS] })), {
    foreman: [TOOLS, CLI],
    workflows: [CLI],
    inspector: [CLI],
  });
  // Its group reads off and lists it as pickable; switching on completes the entry.
  const { groups } = addGroups([CLI], [{ path: "~/code/tools", resolved: TOOLS }], [CLI], [inner]);
  assert.equal(groups[0]!.folder?.path, TOOLS);
  assert.equal(groups[0]!.on, false);
  assert.equal(groups[0]!.coveredBy, null);
  assert.deepEqual(groups[0]!.candidates, [CLI]);
  assert.deepEqual(groups[0]!.covered, []);
});

test("a partly covered repository with grants of its own gets its missing grants from its row, keeping its own", () => {
  // `cli` sits under a Foreman-only folder and already holds its own Inspector and YOLO entries.
  const inner = foremanOnly();
  const held = lists({ foreman: [TOOLS], inspector: [CLI], shipping: [CLI] });
  // It is in the matrix already, so the add pane leaves it out - as it does any repository with
  // a row - and typing it says so, rather than adding it a second time.
  assert.deepEqual(candidateRepos([CLI], [CLI], [inner]), []);
  assert.deepEqual(planBatchAdd([CLI], [{ ok: true, repoRoot: CLI }], new Set([CLI]), [inner]).errors, [`${CLI} is already in the matrix.`]);
  // Its group still lists and counts it, as in the matrix, neither pickable nor "trusted by folder".
  const { groups } = addGroups([CLI], [{ path: "~/code/tools", resolved: TOOLS }], [], [inner]);
  assert.deepEqual(
    { candidates: groups[0]!.candidates, covered: groups[0]!.covered, inMatrix: groups[0]!.inMatrix },
    { candidates: [], covered: [], inMatrix: [CLI] },
  );
  // Its row is where the missing grant is: Workflows is a working "grant" cell, Foreman the
  // folder's, and its own Inspector and YOLO cells are its own.
  const row = trustMatrix(held, [inner]).folders[0]!.rows[0]!;
  assert.equal(row.repo, CLI);
  assert.deepEqual(row.source, { foreman: "folder", workflows: "off", inspector: "own", merge: "own" });
  // Granting it writes only the Workflows list, and leaves its own entries where they were.
  const patch = grantPatch("workflows", CLI, false, held);
  assert.deepEqual(patch, { subsystem: "workflows", repoAllowlist: [CLI], trustStaged: null });
  const after = { ...held, workflows: patch.repoAllowlist };
  assert.deepEqual(trustMatrix(after, [inner]).folders[0]!.rows[0]!.source, {
    foreman: "folder", workflows: "own", inspector: "own", merge: "own",
  });
});

test("grants from overlapping folders add up: a full folder above completes a partial one", () => {
  const outer = folder(CODE, [CLI]);
  const inner = foremanOnly();
  assert.equal(fullyCoveredBy(CLI, [outer, inner])?.path, TOOLS);
  assert.deepEqual(candidateRepos([CLI], [], [outer, inner]), []);
  const { groups } = addGroups([CLI], [{ path: "~/code/tools", resolved: TOOLS }], [], [outer, inner]);
  // On, but held by the folder above: switching this group off would not stop trust.
  assert.equal(groups[0]!.on, true);
  assert.equal(groups[0]!.coveredBy?.path, CODE);
  assert.deepEqual(groups[0]!.covered, [CLI]);
});

// ---- revoking ------------------------------------------------------------------------------

test("stopping trust in a folder sorts every repository by what it loses", () => {
  const api = `${CODE}/api`;
  const web = `${CODE}/web`;
  const yolo = `${CODE}/yolo`;
  const own = `${CODE}/own`;
  const code = folder(CODE, [api, web, yolo, own]);
  const matrix = trustMatrix(
    trustedCode({ foreman: [own], workflows: [own], inspector: [web, own], shipping: [yolo] }),
    [code],
  );
  assert.deepEqual(folderRevokeImpact(code, allMatrixRows(matrix), [code]), {
    // Nothing of its own: everything goes.
    lose: [api],
    // Its own Inspector entry, and its own YOLO merges, stay; the folder's grants go.
    partial: [
      { repo: web, grants: ["foreman", "workflows"] },
      { repo: yolo, grants: ["foreman", "workflows", "inspector"] },
    ],
    // Holds all three itself: the folder gave it nothing it lacks.
    keep: [own],
  });
});

test("removing an outer folder names what a repository nested under a narrower inner folder loses", () => {
  // The outer folder grants all three; the inner one only Foreman. The matrix nests `cli` under
  // the inner folder, but removing the OUTER one takes its Workflows and GitHub Inspector.
  const outer = folder(CODE, [CLI]);
  const inner = foremanOnly();
  const matrix = trustMatrix(lists({ foreman: [CODE, TOOLS], workflows: [CODE], inspector: [CODE] }), [outer, inner]);
  const rows = allMatrixRows(matrix);
  assert.deepEqual(matrix.folders.find((f) => f.folder.path === CODE)!.rows, []);
  assert.deepEqual(folderRevokeImpact(outer, rows, [outer, inner]), {
    lose: [],
    partial: [{ repo: CLI, grants: ["workflows", "inspector"] }],
    keep: [],
  });
  // Removing the inner one costs `cli` nothing: the outer folder still gives it all three.
  assert.deepEqual(folderRevokeImpact(inner, rows, [outer, inner]), { lose: [], partial: [], keep: [CLI] });
});


// ---- markup ----------------------------------------------------------------------------------

function folderRowHtml(
  open: boolean,
  over: Partial<TrustedFolderView> = {},
  extra: { listedDeeper?: number; coverageUnknown?: boolean; onMarkSeen?: () => void } = {},
): string {
  const api = `${CODE}/api`;
  const code = folder(CODE, [api], over);
  const matrix = trustMatrix(trustedCode(), [code]);
  const row = matrix.folders[0]!;
  return renderToStaticMarkup(createElement(FolderMatrixRow, {
    row,
    nested: row.rows,
    open,
    busy: false,
    checksArmed: false,
    localReview: false,
    onToggle: () => {},
    onRemove: () => {},
    renderNested: (r: TrustMatrixRow) => createElement("div", { key: r.repo, className: "nested-probe" }, r.repo),
    ...extra,
  }));
}

test("a folder row counts every repository it reaches, including ones listed under a folder inside it", () => {
  // One nested here, two more listed under a trusted folder within it: it covers three.
  const html = folderRowHtml(false, {}, { listedDeeper: 2 });
  assert.match(html, /aria-label="~\/code, 3 repositories"/);
  assert.match(html, />3 repositories</);
});

test("a folder row whose coverage is unknown says so rather than counting zero", () => {
  const html = folderRowHtml(true, { coveredRepos: [] }, { coverageUnknown: true });
  assert.match(html, /aria-label="~\/code, repositories unknown"/);
  assert.doesNotMatch(html, /0 repositories/);
  assert.doesNotMatch(html, /No indexed repository is inside it/);
});

test("a folder row is collapsed by default, names its count, and offers removal", () => {
  const html = folderRowHtml(false);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-label="~\/code, 1 repository"/);
  assert.match(html, /aria-label="Stop trusting ~\/code"/);
  // Three dashed pills and "per repo" under YOLO merges; none of them is a button.
  assert.equal(html.match(/settings-grant is-folder/g)?.length, 3);
  assert.match(html, /per repo/);
  assert.doesNotMatch(html, /aria-pressed/);
  assert.doesNotMatch(html, /nested-probe/);
});

test("a folder row with new arrivals says how many, and offers Mark seen", () => {
  const arrived = { coveredRepos: [{ path: `${CODE}/api`, firstSeenAt: 1_000 }, { path: `${CODE}/web`, firstSeenAt: 2_000 }] };
  const html = folderRowHtml(false, arrived, { onMarkSeen: () => {} });
  assert.match(html, /class="trust-new-tag trust-new-count"[^>]*>\+2 new</);
  assert.match(html, /<button type="button" class="settings-link trust-mark-seen"[^>]*>Mark seen<\/button>/);
  // The count stays the disclosure's name, so the row is found by it whatever arrived.
  assert.match(html, /aria-label="~\/code, 2 repositories"/);
  // The first marked seen (the daemon then serves it no time): one is still new.
  const oneSeen = { coveredRepos: [{ path: `${CODE}/api`, firstSeenAt: null }, { path: `${CODE}/web`, firstSeenAt: 2_000 }] };
  assert.match(folderRowHtml(false, oneSeen, { onMarkSeen: () => {} }), />\+1 new</);
  // Both marked seen: no chip and no Mark seen.
  const bothSeen = { coveredRepos: [{ path: `${CODE}/api`, firstSeenAt: null }, { path: `${CODE}/web`, firstSeenAt: null }] };
  const seen = folderRowHtml(false, bothSeen, { onMarkSeen: () => {} });
  assert.doesNotMatch(seen, /new</);
  assert.doesNotMatch(seen, /Mark seen/);
});

test("under a filter, a folder row's chip counts only the arrivals the filter keeps", () => {
  const arrived = { coveredRepos: [{ path: `${CODE}/api`, firstSeenAt: 1_000 }, { path: `${CODE}/web`, firstSeenAt: 2_000 }] };
  const code = folder(CODE, [], arrived);
  const row = trustMatrix(trustedCode(), [code]).folders[0]!;
  const html = renderToStaticMarkup(createElement(FolderMatrixRow, {
    row,
    nested: row.rows.filter((r) => r.repo.endsWith("/web")),
    open: false,
    busy: false,
    checksArmed: false,
    localReview: false,
    onToggle: () => {},
    onRemove: () => {},
    renderNested: () => createElement("div"),
    onMarkSeen: () => {},
  }));
  assert.match(html, />\+1 new</);
});

test("the rows Mark seen reads are the filter's: nested rows of kept folders, open or not, then kept top-level rows", () => {
  const code = folder(CODE, [`${CODE}/api`, `${CODE}/web`]);
  const matrix = trustMatrix(trustedCode({ foreman: ["/elsewhere/repo"] }), [code]);
  const [api, web] = matrix.folders[0]!.rows;
  const top = matrix.rows[0]!;
  assert.deepEqual(visibleMatrixRows([{ nested: [web!] }], [top]).map((r) => r.repo), [web!.repo, top.repo]);
  assert.deepEqual(visibleMatrixRows([{ nested: [api!, web!] }], []).map((r) => r.repo), [api!.repo, web!.repo]);
  assert.deepEqual(visibleMatrixRows([], []), []);
});

test("a folder row with nothing new draws no chip and no Mark seen", () => {
  const html = folderRowHtml(false, {}, { onMarkSeen: () => {} });
  assert.doesNotMatch(html, /trust-new-count/);
  assert.doesNotMatch(html, /Mark seen/);
});

test("an open folder row draws its nested repositories", () => {
  const html = folderRowHtml(true);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<div class="nested-probe">\/Users\/dev\/code\/api<\/div>/);
});

test("an unsafe or drifted folder row says so", () => {
  assert.match(folderRowHtml(false, { unsafe: true }), /broader than a trusted folder may be/);
  const drifted = folderRowHtml(false, { drift: true, resolvedNow: "/Volumes/dev/code" });
  assert.match(drifted, /now resolves to \/Volumes\/dev\/code/);
});

function confirmHtml(over: Partial<TrustedFolderView> = {}, coverageUnknown = false, coverageMayBeOutdated = false): string {
  const api = `${CODE}/api`;
  const web = `${CODE}/web`;
  const code = folder(CODE, [api, web], over);
  const matrix = trustMatrix(trustedCode({ shipping: [web] }), [code]);
  return renderToStaticMarkup(createElement(FolderRevokeConfirm, {
    folder: code,
    rows: allMatrixRows(matrix),
    folders: [code],
    busy: false,
    onStop: () => {},
    onKeep: () => {},
    onCancel: () => {},
    coverageUnknown,
    coverageMayBeOutdated,
  }));
}

test("with coverage unknown, the confirmation says so instead of naming no repository", () => {
  const html = confirmHtml({ coveredRepos: [] }, true);
  assert.match(html, /which repositories are inside ~\/code is unknown/);
  assert.match(html, /Every repository inside it loses the trust this folder gives/);
  assert.doesNotMatch(html, /No indexed repository is inside it/);
  // Nothing to convert into per-repository grants, and the daemon would refuse it.
  assert.doesNotMatch(html, /Keep each as its own grant instead/);
  // Stopping trust stays possible - drawn and enabled: revoking is the safe direction.
  assert.match(html, /<button type="button" class="btn btn-danger" aria-describedby="[^"]*">Stop trusting ~\/code<\/button>/);
});

test("the live-sessions sentence appears only when Foreman or Workflows is actually lost", () => {
  // The folder grants all three and `api` loses them: live answers and repairs stop.
  assert.match(confirmHtml(), /stop getting live Foreman answers and Live repairs/);
  // A folder in GitHub Inspector's list only: nothing live is lost, so nothing is said about it.
  const inspectorOnly = confirmHtml({ grants: { foreman: false, workflows: false, inspector: true } });
  assert.match(inspectorOnly, /Loses some grants|lose all trust/);
  assert.doesNotMatch(inspectorOnly, /stop getting live Foreman answers/);
  // Who is inside is unknown: the sentence stays, since it may well apply.
  assert.match(confirmHtml({ coveredRepos: [] }, true), /stop getting live Foreman answers and Live repairs/);
  // Only the capability this removal stops is named.
  const foremanOnly = confirmHtml({ grants: { foreman: true, workflows: false, inspector: false } });
  assert.match(foremanOnly, /stop getting live Foreman answers from their next prompt/);
  assert.doesNotMatch(foremanOnly, /Live repairs/);
  const workflowsOnly = confirmHtml({ grants: { foreman: false, workflows: true, inspector: false } });
  assert.match(workflowsOnly, /stop getting Live repairs from their next prompt/);
  assert.doesNotMatch(workflowsOnly, /live Foreman answers/);
});

test("after a failed refresh the confirmation still names who it knows of, and says the list may be incomplete", () => {
  const html = confirmHtml({}, false, true);
  assert.match(html, /Loses all trust: .*api/);
  assert.match(html, /The newest read of the folders failed, so this list may be missing repositories/);
  assert.doesNotMatch(confirmHtml(), /The newest read of the folders failed/);
});

test("Keep each names any repository it cannot reach because the index does not list it", () => {
  // `web` holds its own YOLO merges, so it has a row, but the index does not list it: Keep each
  // converts only what the daemon's scan finds, so `web` loses the folder's grants either way.
  const html = confirmHtml({ coveredRepos: [{ path: `${CODE}/api`, firstSeenAt: null }] });
  assert.match(html, /Keep each as its own grant does not reach .*web.*: it is outside the indexed directories, so it loses the folder(&#x27;|')s grants either way/);
  assert.doesNotMatch(confirmHtml(), /does not reach/);
});

test("Keep each names only the grants the folder gives, which are the entries it creates", () => {
  assert.match(confirmHtml(), /Give each repository in the folder its own Foreman, Workflows, GitHub Inspector grants, then stop/);
  const workflowsOnly = confirmHtml({ grants: { foreman: false, workflows: true, inspector: false } });
  assert.match(workflowsOnly, /Give each repository in the folder its own Workflows grant, then stop/);
  assert.doesNotMatch(workflowsOnly, /its own Foreman/);
});

test("the revoke confirmation names the repositories and offers keeping each", () => {
  const html = confirmHtml();
  assert.match(html, /role="group" aria-label="Stop trusting ~\/code\?"/);
  assert.match(html, /Loses all trust: .*api/);
  assert.match(html, /Loses some grants: .*web.* \(Foreman, Workflows, GitHub Inspector\)\. The rest of their grants stay\./);
  assert.match(html, />Stop trusting ~\/code</);
  assert.match(html, />Keep each as its own grant instead</);
  assert.match(html, />Cancel</);
});

test("an unsafe folder is only ever removed, never converted into one grant per repository", () => {
  assert.doesNotMatch(confirmHtml({ unsafe: true }), /Keep each as its own grant instead/);
});

// ---- the panel, flag on and off -----------------------------------------------------------------

const FLAGS_ON: FeatureFlagsConfig = { enableAll: false, overrides: { "trusted-folders": true } };
const FLAGS_OFF: FeatureFlagsConfig = { enableAll: false, overrides: { "trusted-folders": false } };

function panel(flags: FeatureFlagsConfig): string {
  const foreman = {
    config: ForemanConfigSchema.parse({ repoAllowlist: [] }),
    status: null, backlogPlan: null, episodes: [], update: async () => true, refresh: async () => {}, error: null,
  } as ForemanState;
  const inspector = {
    config: InspectorConfigSchema.parse({ repoAllowlist: [] }),
    inspections: [], model: null, runner: null, update: async () => true, refresh: async () => {},
    resolveFindings: async () => true, error: null,
  } as InspectorState;
  const shipping = {
    config: ShippingConfigSchema.parse({ repoAllowlist: [], autoMerge: false }),
    inspections: [], update: async () => true, error: null,
  } as ShippingState;
  const workflows: WorkflowSettingsState = {
    testEvidenceAudit: null,
    config: { ...DEFAULT_WORKFLOW_CONFIG, repoAllowlist: [], checksEnabled: false },
    status: null, update: async () => true, error: null,
  };
  return renderToStaticMarkup(createElement(
    FeatureFlagsContext.Provider,
    { value: flags },
    createElement(TrustPanel, { foreman, workflows, inspector, shipping, checks: checksArmedReading(workflows.config, false) }),
  ));
}

test("with the flag on, the folders anchor and copy render before any data has answered", () => {
  const html = panel(FLAGS_ON);
  assert.match(html, /data-anchor="trust\/folders"/);
  assert.match(html, /Trusting a folder gives every repository inside it, at any depth, Foreman, Workflows/);
  assert.match(html, /aria-label="Repository or folder path"/);
  // The selectable list keeps the name the Trust specs select by.
  assert.match(html, /aria-label="Repositories to add"/);
});

test("with the flag off, the pane renders as it did before trusted folders", () => {
  const html = panel(FLAGS_OFF);
  assert.doesNotMatch(html, /trust\/folders/);
  assert.doesNotMatch(html, /Trusting a folder/);
  assert.match(html, /aria-label="Repository path"/);
  assert.match(html, /placeholder="or type a path…"/);
});

function workflowsPanel(flags: FeatureFlagsConfig): string {
  const state: WorkflowSettingsState = {
    config: { ...DEFAULT_WORKFLOW_CONFIG, repoAllowlist: [] },
    status: null, testEvidenceAudit: null, update: async () => true, error: null,
  };
  return renderToStaticMarkup(createElement(
    FeatureFlagsContext.Provider,
    { value: flags },
    withOverlayHost(createElement(WorkflowSettingsPanel, { state, onNavigate: () => {} })),
  ));
}

test("Workflows points Trust repositories Claude Code starts in at Trusted folders, only with the flag on", () => {
  const hint = /Adds one repository at a time\. To trust a whole folder, use Trusted folders in\s+Trust\./;
  assert.match(workflowsPanel(FLAGS_ON), hint);
  assert.doesNotMatch(workflowsPanel(FLAGS_OFF), hint);
});
