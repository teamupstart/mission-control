import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  REPO_CLONE_ERROR_CODES,
  type RepoCloneConfigView,
  type RepoCloneJob,
  type RepoCloneResolution,
} from "../src/shared/repo-clone.ts";
import { GH_AUTH_SIGN_IN_REMEDY, SETUP_REPOSITORY_ANCHORS } from "../src/shared/setup-catalog.ts";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import type { TrustedFolderView } from "../src/shared/trusted-folders.ts";
import {
  cloneFolderGate,
  firstRunCardVisible,
  trustBox,
  trustToSend,
  trustedFolderCovering,
} from "../src/web/lib/first-run-clone.ts";
import {
  CLONE_COPY,
  CLONE_ERROR_ACTIONS,
  CLONE_ERROR_HINTS,
  cloneJobStatusText,
  agentConfigLine,
  formatSize,
} from "../src/web/lib/repo-clone-copy.ts";
import { dispatchRepoCount } from "../src/web/components/DispatchFirstRunCard.tsx";
import { CloneJobRow, InlineCode, layoutOfJob, reusedCheckout } from "../src/web/components/CloneJobRow.tsx";
import { fresherJob, newestJobFor } from "../src/web/useCloneJobs.ts";
import { FirstRunCloneCard } from "../src/web/components/FirstRunCloneCard.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import type { RepoIndexState } from "../src/web/useRepoIndex.ts";

const SUGGESTED: RepoCloneConfigView = {
  directory: "/home/ada/code",
  source: "suggested",
  suggested: { path: "/home/ada/code", source: "fallback" },
  indexManagedBy: null,
};

function folder(path: string, over: Partial<TrustedFolderView> = {}): TrustedFolderView {
  return {
    path,
    displayPath: path.replace("/home/ada", "~"),
    resolvedNow: path,
    drift: false,
    grants: { foreman: true, workflows: true, inspector: true },
    indexed: true,
    coveredRepos: [],
    unsafe: false,
    ...over,
  } as TrustedFolderView;
}

function job(over: Partial<RepoCloneJob> = {}): RepoCloneJob {
  return {
    id: "job-1",
    owner: "ada",
    name: "widgets",
    directory: "/home/ada/code",
    destination: "/home/ada/code/widgets",
    state: "cloning",
    percent: 40,
    phaseText: "Receiving objects",
    trust: "none",
    trusted: false,
    trustError: null,
    error: null,
    agentConfig: [],
    requestIds: [],
    startedAt: 1,
    endedAt: null,
    ...over,
  };
}

test("the first-run card shows for an empty index, and stays while it holds a clone", () => {
  assert.equal(firstRunCardVisible({ flagOn: true, repoCount: 0, holdsClone: false }), true);
  // A repository in the index means the card is not for this install (D5).
  assert.equal(firstRunCardVisible({ flagOn: true, repoCount: 3, holdsClone: false }), false);
  // The clone's own success fills the index; the card holding it must not unmount its done row.
  assert.equal(firstRunCardVisible({ flagOn: true, repoCount: 1, holdsClone: true }), true);
  // An index that has not answered is never an empty one.
  assert.equal(firstRunCardVisible({ flagOn: true, repoCount: null, holdsClone: false }), false);
  // With the preview off nothing differs from phase 1, even while holding.
  assert.equal(firstRunCardVisible({ flagOn: false, repoCount: 0, holdsClone: false }), false);
  assert.equal(firstRunCardVisible({ flagOn: false, repoCount: 0, holdsClone: true }), false);
});

test("Dispatch counts the index as unknown while it loads or cannot be read", () => {
  assert.equal(dispatchRepoCount({ repos: [], loading: true, unavailable: false }), null);
  assert.equal(dispatchRepoCount({ repos: [], loading: false, unavailable: true }), null);
  assert.equal(dispatchRepoCount({ repos: [], loading: false, unavailable: false }), 0);
  assert.equal(dispatchRepoCount({ repos: ["/a", "/b"], loading: false, unavailable: false }), 2);
});

test("Clone stays disabled until the clone folder is a saved choice", () => {
  assert.deepEqual(cloneFolderGate(SUGGESTED), { ready: false, reason: CLONE_COPY.folderRequired });
  assert.deepEqual(cloneFolderGate({ ...SUGGESTED, source: "saved" }), { ready: true, reason: null });
  assert.equal(cloneFolderGate(null).ready, false);
  // An environment-managed index does not block a clone: the daemon accepts a saved folder that is
  // indexed or inside an indexed directory, so a saved folder is ready and an unsaved one still is not.
  assert.deepEqual(cloneFolderGate({ ...SUGGESTED, source: "saved", indexManagedBy: "environment" }), { ready: true, reason: null });
  assert.deepEqual(cloneFolderGate({ ...SUGGESTED, indexManagedBy: "environment" }), { ready: false, reason: CLONE_COPY.folderRequired });
});

test("a trusted folder covers a clone into it or beneath it, only with all three grants and no drift", () => {
  const code = folder("/home/ada/code");
  assert.equal(trustedFolderCovering([code], "/home/ada/code"), code);
  assert.equal(trustedFolderCovering([code], "/home/ada/code/"), code);
  assert.equal(trustedFolderCovering([code], "/home/ada/code/work"), code);
  // A sibling that merely shares a prefix is not inside it.
  assert.equal(trustedFolderCovering([code], "/home/ada/code-two"), null);
  assert.equal(trustedFolderCovering([code], "/home/ada"), null);
  assert.equal(trustedFolderCovering([folder("/home/ada/code", { grants: { foreman: true, workflows: false, inspector: true } })], "/home/ada/code"), null);
  assert.equal(trustedFolderCovering([folder("/home/ada/code", { drift: true })], "/home/ada/code"), null);
  assert.equal(trustedFolderCovering([folder("/home/ada/code", { unsafe: true })], "/home/ada/code"), null);
  assert.equal(trustedFolderCovering(null, "/home/ada/code"), null);
});

test("the trust box has three states and can never ask for more than the Add repositories grants", () => {
  const owned = { owner: "ada", ownedByViewer: true };
  const foreign = { owner: "torvalds", ownedByViewer: false };

  // Ticked for the signed-in account or its organizations, offering the clone folder.
  const own = trustBox({ trustedFoldersOn: true, resolution: owned, directory: "/home/ada/code", covering: null });
  assert.deepEqual(own, {
    kind: "offer",
    trust: "folder",
    label: CLONE_COPY.trustFolderLabel("/home/ada/code"),
    checked: true,
    note: null,
  });
  assert.equal(trustToSend(own, true), "folder");
  assert.equal(trustToSend(own, false), "none");

  // Unticked for anyone else, with the reason.
  const other = trustBox({ trustedFoldersOn: true, resolution: foreign, directory: "/home/ada/code", covering: null });
  assert.equal(other?.kind === "offer" && other.checked, false);
  assert.equal(other?.kind === "offer" && other.note, "You are not a member of torvalds");

  // Trusted folders off: the one repository, so the daemon never refuses `trust-folders-off`.
  const single = trustBox({ trustedFoldersOn: false, resolution: owned, directory: "/home/ada/code", covering: null });
  assert.equal(single?.kind === "offer" && single.trust, "repository");
  assert.equal(single?.kind === "offer" && single.label, CLONE_COPY.trustRepositoryLabel);

  // Already covered: nothing to tick, and nothing is sent.
  const covered = trustBox({ trustedFoldersOn: true, resolution: owned, directory: "/home/ada/code", covering: folder("/home/ada/code") });
  assert.deepEqual(covered, { kind: "covered", folder: "~/code" });
  assert.equal(trustToSend(covered, true), "none");

  // Nothing resolved yet, nothing to offer.
  assert.equal(trustBox({ trustedFoldersOn: true, resolution: null, directory: "/home/ada/code", covering: null }), null);
  assert.equal(trustToSend(null, true), "none");
});

test("every clone error code has a next step and a set of actions", () => {
  for (const code of REPO_CLONE_ERROR_CODES) {
    assert.ok(CLONE_ERROR_HINTS[code].trim().length > 0, `${code} has words`);
    assert.ok(Array.isArray(CLONE_ERROR_ACTIONS[code]), `${code} has actions`);
  }
  assert.deepEqual(Object.keys(CLONE_ERROR_HINTS).sort(), [...REPO_CLONE_ERROR_CODES].sort());
  assert.deepEqual(Object.keys(CLONE_ERROR_ACTIONS).sort(), [...REPO_CLONE_ERROR_CODES].sort());
  assert.ok(CLONE_ERROR_ACTIONS["gh-auth"].includes("sign-in"));
  assert.ok(CLONE_ERROR_ACTIONS.sso.includes("authorize"));
  // A full index is made room in elsewhere, so the failed clone can be started again afterwards.
  assert.deepEqual(CLONE_ERROR_ACTIONS["index-full"], ["open-setup", "retry"]);
  // With Trusted folders off, the same clone can be started again untrusted, which plain Retry cannot.
  assert.deepEqual(CLONE_ERROR_ACTIONS["trust-folders-off"], ["retry-untrusted", "retry"]);
  assert.ok(CLONE_ERROR_ACTIONS["gh-missing"].includes("open-setup"));
  // A repaired gh is followed by starting the same clone again from its row.
  assert.deepEqual(CLONE_ERROR_ACTIONS["gh-missing"], ["open-setup", "retry"]);
  assert.deepEqual(CLONE_ERROR_ACTIONS["gh-outdated"], ["open-setup", "retry"]);
  assert.ok(CLONE_ERROR_ACTIONS["gh-outdated"].includes("open-setup"));
  // Only a transient or fixable failure offers Retry; a typo has nothing to retry.
  assert.equal(CLONE_ERROR_ACTIONS.unparseable.length, 0);
});

test("job status text, sizes and the agent-config notice read in plain words", () => {
  assert.equal(cloneJobStatusText(job()), "Receiving objects 40%");
  assert.equal(cloneJobStatusText(job({ percent: null, phaseText: "" })), "Cloning");
  assert.equal(cloneJobStatusText(job({ state: "queued" })), "Waiting to start");
  assert.equal(cloneJobStatusText(job({ state: "interrupted" })), "Interrupted when Mission Control restarted");
  assert.equal(formatSize(120), "120 KB");
  assert.equal(formatSize(5 * 1024), "5 MB");
  assert.equal(formatSize(2 * 1024 * 1024), "2.0 GB");
  assert.deepEqual(
    agentConfigLine({ kind: "claude-settings", label: ".claude/settings.json", path: "/r/.claude/settings.json", definesHooks: true, symlink: false }),
    { label: ".claude/settings.json", path: "/r/.claude/settings.json", note: CLONE_COPY.agentConfigHooks },
  );
});

test("a daemon sentence draws its backtick spans as code and leaves plain text alone", () => {
  assert.equal(
    renderToStaticMarkup(createElement(InlineCode, { text: "Run `gh auth login --web` and try again." })),
    "Run <code>gh auth login --web</code> and try again.",
  );
  assert.equal(renderToStaticMarkup(createElement(InlineCode, { text: "No code here." })), "No code here.");
});

test("a retry lands in the layout the first try used", () => {
  assert.equal(layoutOfJob(job()), "name");
  assert.equal(layoutOfJob(job({ destination: "/home/ada/code/ada-widgets" })), "owner-name");
  assert.equal(layoutOfJob(job({ destination: "/home/ada/code/Ada-Widgets/" })), "owner-name");
});

test("the sign-in button has one name, on the Setup remedy and in the clone card", () => {
  assert.equal(GH_AUTH_SIGN_IN_REMEDY.kind === "command" && GH_AUTH_SIGN_IN_REMEDY.actionLabel, CLONE_COPY.signIn);
  assert.equal(CLONE_COPY.signIn, "Sign in with gh");
});

test("the Clone folder control's anchor is the one Setup draws", () => {
  const control = ALL_SETTINGS_CONTROLS.find((entry) => entry.id === "repository-clone-folder");
  assert.equal(control?.anchor, SETUP_REPOSITORY_ANCHORS.cloneFolder);
  // Drawn now, so it is no longer withheld from settings search.
  assert.equal((control as { withheld?: true } | undefined)?.withheld, undefined);
});

function row(over: Partial<RepoCloneJob>, extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(CloneJobRow, { subject: { kind: "job", job: job(over) }, ...extra }));
}

test("a cloning row shows determinate progress and Cancel clone; a large one says the form can close", () => {
  const html = row({}, { sizeKb: 2 * 1024 * 1024 });
  assert.match(html, /<progress[^>]*value="40"/);
  assert.match(html, /Cancel clone/);
  assert.match(html, /You can close this form/);
  // Until git reports a percentage the bar has no value (indeterminate), not 0.
  assert.doesNotMatch(row({ percent: null }), /<progress[^>]*value=/);
  assert.doesNotMatch(row({}, { sizeKb: 10 }), /You can close this form/);
});

test("a failed row carries the daemon's sentence, the next step and the actions for its code", () => {
  const auth = row({ state: "failed", error: { code: "gh-auth", message: "Not signed in to github.com. Run `gh auth login --web` and try again." } });
  assert.match(auth, /Not signed in to github\.com/);
  assert.match(auth, /Sign in with gh/);
  assert.match(auth, />Retry</);

  const sso = row({ state: "failed", error: { code: "sso", message: "acme requires SAML.", authorizeUrl: "https://github.com/orgs/acme/sso?authorization_request=x" } });
  assert.match(sso, /href="https:\/\/github\.com\/orgs\/acme\/sso\?authorization_request=x"/);
  assert.match(sso, /Authorize on GitHub/);

  // A missing gh is repaired in Setup and then retried: both are offered, and Open Setup needs its handler.
  const missing = row({ state: "failed", error: { code: "gh-missing", message: "The GitHub CLI (gh) is not installed." } }, { onOpenSetup: () => undefined });
  assert.match(missing, /Open Setup/);
  assert.match(missing, />Retry</);
  assert.doesNotMatch(row({ state: "failed", error: { code: "gh-missing", message: "x" } }), /Open Setup/);
});

test("a done row says what was trusted and lists every agent-config file it carries", () => {
  const config = [
    { kind: "claude-settings", label: ".claude/settings.json", path: "/home/ada/code/widgets/.claude/settings.json", definesHooks: true, symlink: false },
    { kind: "agents-md", label: "AGENTS.md", path: "/home/ada/code/widgets/AGENTS.md", definesHooks: false, symlink: false },
  ] as RepoCloneJob["agentConfig"];
  const trusted = row({ state: "done", percent: 100, trust: "folder", trusted: true, agentConfig: config });
  assert.match(trusted, /Trusted for Foreman, Workflows and GitHub Inspector/);
  assert.match(trusted, /\.claude\/settings\.json/);
  assert.match(trusted, /defines hooks, which run shell commands/);
  assert.match(trusted, /\/home\/ada\/code\/widgets\/AGENTS\.md/);

  const covered = row({ state: "done", trust: "none", trusted: true }, { coveredBy: "~/code" });
  assert.match(covered, /Covered by the trusted folder ~\/code/);
  assert.match(covered, /carries no agent configuration/);
  // Where the covering folder is not known (Setup's Clones list), the line does not name one:
  // the clone folder is not necessarily the trusted folder, since a trusted ancestor covers it too.
  const unknown = row({ state: "done", trust: "none", trusted: true, directory: "/home/ada/code/clones" });
  assert.match(unknown, />Covered by a trusted folder</);
  assert.doesNotMatch(unknown, /Covered by the trusted folder/);

  assert.match(row({ state: "done", trust: "folder", trusted: false, trustError: "folder is too broad" }), /trust was not applied: folder is too broad/);
  assert.match(row({ state: "done", trust: "none", trusted: false }), /Not trusted/);
});

test("a finished row offers Dismiss only when its surface can put it away", () => {
  assert.doesNotMatch(row({ state: "done" }), />Dismiss</);
  assert.match(row({ state: "done" }, { onDismiss: () => undefined }), />Dismiss</);
  // A running clone is never dismissed: Cancel clone is its control.
  assert.doesNotMatch(row({}, { onDismiss: () => undefined }), />Dismiss</);
});

test("a resolved row names where the clone lands, and what a collision means", () => {
  const resolution: RepoCloneResolution = {
    owner: "ada",
    name: "widgets",
    visibility: "public",
    isFork: false,
    parent: null,
    archived: false,
    diskUsageKb: 120,
    defaultBranch: "main",
    viewerPermission: "WRITE",
    ownedByViewer: true,
    onDisk: null,
    destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: "other", alternative: "/home/ada/code/ada-widgets" },
  };
  const html = renderToStaticMarkup(createElement(CloneJobRow, { subject: { kind: "resolved", resolution } }));
  assert.match(html, /ada\/widgets · public · 120 KB/);
  assert.match(html, /Will be cloned to/);
  assert.match(html, /never overwritten/);
  assert.match(html, /ada-widgets/);
});

test("the card asks for the folder, offers both doors, and holds Clone until the folder is saved", () => {
  const index = { view: null, error: null, writing: false } as unknown as RepoIndexState;
  const flags = { ...FEATURE_FLAGS_DEFAULTS };
  const html = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flags }, createElement(FirstRunCloneCard, { index })),
  );
  assert.match(html, /Clone your first repository/);
  assert.match(html, /aria-label="GitHub repository"/);
  assert.match(html, /My checkouts are elsewhere/);
  // Clone is disabled while the folder has not been read, let alone confirmed.
  assert.match(html, /<button[^>]*disabled=""[^>]*>Clone<\/button>/);
});

test("the newest job for a repository is found by name, whatever the case, and nothing is null", () => {
  const oldest = job({ id: "a", owner: "ada", name: "widgets", startedAt: 100, state: "failed" });
  const newest = job({ id: "b", owner: "ada", name: "widgets", startedAt: 300, state: "done" });
  const middle = job({ id: "c", owner: "ada", name: "widgets", startedAt: 200, state: "cancelled" });
  const other = job({ id: "d", owner: "ada", name: "gadgets", startedAt: 900 });
  // Listed with the oldest first and the newest in the middle, so neither first nor last wins by position.
  const jobs = [oldest, newest, middle, other];
  assert.equal(newestJobFor(jobs, "ada/widgets")?.id, "b");
  assert.equal(newestJobFor(jobs, "ADA/Widgets")?.id, "b");
  assert.equal(newestJobFor(jobs, "  ada/widgets  ")?.id, "b");
  assert.equal(newestJobFor(jobs, "ada/gadgets")?.id, "d");
  assert.equal(newestJobFor(jobs, "ada/missing"), null);
  assert.equal(newestJobFor([], "ada/widgets"), null);
  // A job's own mixed-case owner and name match a lower-case reference.
  assert.equal(newestJobFor([job({ id: "e", owner: "Ada", name: "Widgets", startedAt: 1 })], "ada/widgets")?.id, "e");
  // The input list is not reordered.
  assert.deepEqual(jobs.map((entry) => entry.id), ["a", "b", "c", "d"]);
});

test("a clone that ended at a checkout the machine already had says so instead of saying it cloned", () => {
  const cloned = job({ state: "done", directory: "/home/ada/code", destination: "/home/ada/code/widgets" });
  const reused = job({ state: "done", directory: "/home/ada/code", destination: "/home/ada/elsewhere/widgets" });
  assert.equal(reusedCheckout(cloned), false);
  assert.equal(reusedCheckout(job({ directory: "/home/ada/code/", destination: "/home/ada/code/ada-widgets/" })), false);
  assert.equal(reusedCheckout(reused), true);
  assert.match(renderToStaticMarkup(createElement(CloneJobRow, { subject: { kind: "job", job: cloned } })), /Cloned to <code>\/home\/ada\/code\/widgets<\/code>/);
  const html = renderToStaticMarkup(createElement(CloneJobRow, { subject: { kind: "job", job: reused } }));
  assert.match(html, /Already on this machine at <code>\/home\/ada\/elsewhere\/widgets<\/code>/);
  assert.doesNotMatch(html, /Cloned to/);
});

test("a checkout already on this machine is trusted as that repository, and judged where it is", () => {
  const owned = { owner: "ada", ownedByViewer: true };
  // With Trusted folders on, the clone folder is not what covers a checkout that lives elsewhere:
  // the daemon trusts it as one repository, so the box offers exactly that.
  const offer = trustBox({ trustedFoldersOn: true, resolution: owned, directory: "/home/ada/code", covering: null, existingCheckout: "/srv/mine/widgets" });
  assert.equal(offer?.kind === "offer" && offer.trust, "repository");
  assert.equal(offer?.kind === "offer" && offer.label, CLONE_COPY.trustRepositoryLabel);
  assert.equal(trustToSend(offer, true), "repository");
  // A trusted clone folder does not cover it...
  const folders = [folder("/home/ada/code")];
  assert.equal(trustedFolderCovering(folders, "/srv/mine/widgets"), null);
  // ...but a trusted folder that contains it does.
  assert.equal(trustedFolderCovering([folder("/srv/mine")], "/srv/mine/widgets")?.path, "/srv/mine");
  // Without an existing checkout the folder offer is unchanged.
  const fresh = trustBox({ trustedFoldersOn: true, resolution: owned, directory: "/home/ada/code", covering: null, existingCheckout: null });
  assert.equal(fresh?.kind === "offer" && fresh.trust, "folder");
});

test("an action's answer further along than a stale list entry is the one shown", () => {
  const cloning = job({ id: "a", state: "cloning", percent: 40 });
  const cancelled = job({ id: "a", state: "cancelled", percent: 40 });
  // The list still says cloning because its refresh failed; the cancel answered cancelled.
  assert.equal(fresherJob(cloning, cancelled)?.state, "cancelled");
  // The start's answer (queued) never hides the list's later progress.
  assert.equal(fresherJob(cloning, job({ id: "a", state: "queued", percent: null }))?.percent, 40);
  // Equally far along, the list's reading wins: it carries the latest progress.
  assert.equal(fresherJob(job({ id: "a", state: "cloning", percent: 70 }), job({ id: "a", state: "cloning", percent: 40 }))?.percent, 70);
  // A finished job is final: a list that has caught up is shown as it is.
  assert.equal(fresherJob(job({ id: "a", state: "done" }), job({ id: "a", state: "cancelled" }))?.state, "done");
  // No list entry yet: the held job. A different job's entry is never replaced by the held one.
  assert.equal(fresherJob(null, cancelled)?.id, "a");
  assert.equal(fresherJob(job({ id: "b", state: "cloning" }), cancelled)?.id, "b");
  assert.equal(fresherJob(null, null), null);
});
