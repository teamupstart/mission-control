import assert from "node:assert/strict";
import test from "node:test";

import type { RepoCloneJob, RepoCloneResolution } from "../src/shared/repo-clone.ts";
import { dispatchOperations } from "../src/shared/voice-form-targets.ts";
import { CLONE_OPERATION_LABELS } from "../src/web/lib/repo-clone-copy.ts";
import {
  afterCloneLanded,
  cloneEndedWithoutCheckout,
  cloneSubmitRoute,
  doneCloneStillThere,
  repoFieldCloneReadiness,
  repoFieldCloneReference,
  reopenedCloneJob,
} from "../src/web/lib/repo-field-clone.ts";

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
    trust: "repository",
    trusted: false,
    trustError: null,
    error: null,
    agentConfig: [],
    startedAt: 1,
    endedAt: null,
    ...over,
  };
}

function resolution(over: Partial<RepoCloneResolution> = {}): RepoCloneResolution {
  return {
    owner: "ada",
    name: "widgets",
    visibility: "public",
    isFork: false,
    parent: null,
    archived: false,
    diskUsageKb: 120,
    defaultBranch: "main",
    viewerPermission: "ADMIN",
    ownedByViewer: true,
    onDisk: null,
    destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: null, alternative: null },
    ...over,
  };
}

const visible = { flagOn: true, sends: true, repos: ["/home/ada/code/app"] } as const;

test("the Repo field offers a clone for a GitHub name or URL that is not an indexed checkout", () => {
  assert.equal(repoFieldCloneReference({ ...visible, value: "ada/widgets" }), "ada/widgets");
  // A pasted URL is the same repository, in the form jobs are matched by.
  assert.equal(repoFieldCloneReference({ ...visible, value: "https://github.com/ada/widgets" }), "ada/widgets");
  assert.equal(repoFieldCloneReference({ ...visible, value: "  git@github.com:ada/widgets.git " }), "ada/widgets");
  // A checkout path, an indexed value, an empty field or another host offer nothing.
  assert.equal(repoFieldCloneReference({ ...visible, value: "/home/ada/code/app" }), null);
  assert.equal(repoFieldCloneReference({ ...visible, value: "~/code/app" }), null);
  assert.equal(repoFieldCloneReference({ ...visible, value: "" }), null);
  assert.equal(repoFieldCloneReference({ ...visible, value: "https://gitlab.com/ada/widgets" }), null);
  // A first run, with nothing indexed, is no exception: the field clones there too.
  assert.equal(repoFieldCloneReference({ ...visible, repos: [], value: "ada/widgets" }), "ada/widgets");
  // Off, and on the tour's demo form (which sends nothing), the field is as before.
  assert.equal(repoFieldCloneReference({ ...visible, flagOn: false, value: "ada/widgets" }), null);
  assert.equal(repoFieldCloneReference({ ...visible, sends: false, value: "ada/widgets" }), null);
});

test("the footer reads Clone and ... for every operation, and leaves the operations' own labels alone", () => {
  assert.equal(CLONE_OPERATION_LABELS.dispatch, "Clone and dispatch");
  assert.equal(CLONE_OPERATION_LABELS.backlog, "Clone and add to backlog");
  assert.equal(CLONE_OPERATION_LABELS.schedule, "Clone and schedule after dependencies");
  assert.equal(CLONE_OPERATION_LABELS.save, "Clone and save");
  assert.equal(CLONE_OPERATION_LABELS.review, "Clone and review launch");
  // The voice surface's reserved names are the operations' labels, unchanged.
  assert.equal(dispatchOperations.dispatch.label, "Dispatch now");
  assert.equal(dispatchOperations.backlog.label, "Add to backlog");
  for (const operation of Object.keys(dispatchOperations)) assert.ok(operation in CLONE_OPERATION_LABELS);
});

const ready = {
  reference: "ada/widgets",
  resolving: false,
  resolution: resolution(),
  refused: false,
  alternativeChosen: false,
  job: null,
  editingFolder: false,
};

test("a resolved row with no clone running is what lets a footer button go", () => {
  assert.deepEqual(repoFieldCloneReadiness(ready), { kind: "ready" });
  assert.deepEqual(repoFieldCloneReadiness({ ...ready, reference: null }), { kind: "none" });
  // Still asking gh, refused, or a clone under way: nothing may be sent, because the only thing to
  // send would be the reference itself.
  assert.equal(repoFieldCloneReadiness({ ...ready, resolving: true }).kind, "blocked");
  assert.equal(repoFieldCloneReadiness({ ...ready, resolution: null }).kind, "blocked");
  assert.equal(repoFieldCloneReadiness({ ...ready, resolution: null, refused: true }).kind, "blocked");
  assert.equal(repoFieldCloneReadiness({ ...ready, job: { state: "cloning" } }).kind, "blocked");
  assert.equal(repoFieldCloneReadiness({ ...ready, job: { state: "queued" } }).kind, "blocked");
  assert.equal(repoFieldCloneReadiness({ ...ready, editingFolder: true }).kind, "blocked");
  // A start already on its way holds the buttons, so one press is one clone.
  assert.equal(repoFieldCloneReadiness({ ...ready, starting: true }).kind, "blocked");
  // A failed or cancelled clone leaves the row resolved: the button starts it again.
  assert.deepEqual(repoFieldCloneReadiness({ ...ready, job: { state: "failed" } }), { kind: "ready" });
  assert.deepEqual(repoFieldCloneReadiness({ ...ready, job: { state: "cancelled" } }), { kind: "ready" });
});

test("a taken folder needs the other name, and a checkout already on disk is used, not cloned", () => {
  const taken = resolution({ destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: "other", alternative: "/home/ada/code/ada-widgets" } });
  assert.equal(repoFieldCloneReadiness({ ...ready, resolution: taken }).kind, "blocked");
  assert.deepEqual(repoFieldCloneReadiness({ ...ready, resolution: taken, alternativeChosen: true }), { kind: "ready" });
  // The folder already holds this repository: the clone uses it and indexes it.
  const same = resolution({ destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: "same-repository", alternative: null } });
  assert.deepEqual(repoFieldCloneReadiness({ ...ready, resolution: same }), { kind: "ready" });
  const onDisk = repoFieldCloneReadiness({ ...ready, resolution: resolution({ onDisk: { path: "/home/ada/src/widgets" } }) });
  assert.equal(onDisk.kind, "blocked");
  assert.match(onDisk.kind === "blocked" ? onDisk.reason : "", /Use it/);
});

test("a clone with agent configuration stops at done; one without goes straight on (G6)", () => {
  assert.equal(afterCloneLanded(job({ state: "done" })), "submit");
  assert.equal(
    afterCloneLanded(job({
      state: "done",
      agentConfig: [{ kind: "claude-settings", label: ".claude/settings.json", path: "/home/ada/code/widgets/.claude/settings.json", definesHooks: true, symlink: false }],
    })),
    "pause",
  );
});

test("a form that opens again picks up the running or finished clone of its reference, never a failed one", () => {
  const running = job({ id: "a", state: "cloning", startedAt: 5 });
  const done = job({ id: "b", state: "done", startedAt: 9 });
  assert.equal(reopenedCloneJob([running], "ada/widgets")?.id, "a");
  assert.equal(reopenedCloneJob([running, done], "ADA/Widgets")?.id, "b");
  assert.equal(reopenedCloneJob([job({ state: "failed" })], "ada/widgets"), null);
  assert.equal(reopenedCloneJob([job({ state: "cancelled" })], "ada/widgets"), null);
  assert.equal(reopenedCloneJob([job({ state: "interrupted" })], "ada/widgets"), null);
  assert.equal(reopenedCloneJob([running], "ada/other"), null);
  assert.equal(reopenedCloneJob([running], null), null);
});

test("a press with a resolved clone target clones first; voice, and a target not ready, send nothing", () => {
  const readyRow = repoFieldCloneReadiness(ready);
  const resolving = repoFieldCloneReadiness({ ...ready, resolving: true });
  const running = repoFieldCloneReadiness({ ...ready, job: { state: "cloning" } });
  const nothing = repoFieldCloneReadiness({ ...ready, reference: null });
  // A button, ⌘↵ or Guided's final submit: the clone runs, and the operation follows it.
  assert.equal(cloneSubmitRoute(readyRow, false), "clone");
  // Voice can never authorize it: its claim is over the draft with the GitHub name in it, so it is
  // held even with the row ready, and never starts a clone or files a task.
  assert.equal(cloneSubmitRoute(readyRow, true), "hold");
  // Not ready yet: nothing is sent, by any door.
  for (const voice of [false, true]) {
    assert.equal(cloneSubmitRoute(resolving, voice), "hold");
    assert.equal(cloneSubmitRoute(running, voice), "hold");
  }
  // Nothing to clone: the form submits as it always has, voice included.
  assert.equal(cloneSubmitRoute(nothing, false), "submit");
  assert.equal(cloneSubmitRoute(nothing, true), "submit");
});

test("a finished clone picked up on reopen is taken back only if the daemon still places the repository where it landed", () => {
  const landed = job({ state: "done", destination: "/home/ada/code/widgets" });
  // Indexed there, or the folder there still holds this repository: it is still that checkout.
  assert.equal(doneCloneStillThere(landed, resolution({ onDisk: { path: "/home/ada/code/widgets/" } })), true);
  assert.equal(doneCloneStillThere(landed, resolution({
    destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: "same-repository", alternative: null },
  })), true);
  // Removed since (the folder is free again), replaced by another repository, or the repository is
  // now found somewhere else: the old destination is not handed to the Repo field.
  assert.equal(doneCloneStillThere(landed, resolution()), false);
  assert.equal(doneCloneStillThere(landed, resolution({
    destination: { directory: "/home/ada/code", path: "/home/ada/code/widgets", collision: "other", alternative: "/home/ada/code/ada-widgets" },
  })), false);
  assert.equal(doneCloneStillThere(landed, resolution({ onDisk: { path: "/home/ada/src/widgets" } })), false);
});

test("a failed, cancelled or interrupted clone ended without a checkout; a running or finished one did not", () => {
  for (const state of ["failed", "cancelled", "interrupted"] as const) assert.equal(cloneEndedWithoutCheckout(state), true, state);
  for (const state of ["queued", "resolving", "cloning", "finishing", "done"] as const) assert.equal(cloneEndedWithoutCheckout(state), false, state);
});
