import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InspectorVerdictSchema, type LocalInspectorFinding } from "../src/shared/inspector-review.ts";
import { emptyWorkflowCommandView, type WorkflowCommandArtifactDescriptor } from "../src/shared/workflow.ts";
import { personaRepositoryProviderRefusal, localInspectorCapabilityDiagnostic } from "../src/server/inspector/config.ts";
import { planLocalReview } from "../src/server/inspector/verdict.ts";
import { reviewerEvidence } from "../src/server/workflows/local-inspector.ts";
import { runCheck, type RunCheckInput } from "../src/server/workflows/checks.ts";
import { seedGitHistory } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const major = { path: "./app.ts", line: 42, severity: "major", title: "Handle the empty result", body: "The next call receives undefined." } as const;
const minor = { ...major, severity: "minor", title: "Report the fallback" } as const;

test("local planning uses real lines, scrubs findings, and rejects findings outside the submitted diff", () => {
  const plan = planLocalReview({
    verdict: InspectorVerdictSchema.parse({ summary: "Summary", findings: [
      { ...major, severity: "minor" }, major, { ...minor, body: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, { ...major, path: "unchanged.ts" },
    ] }),
    changedPaths: new Set(["app.ts"]), previous: [], prompted: new Set(), blockingSeverity: "major",
  });
  assert.deepEqual(plan.findings.map(f => [f.path, f.line, f.severity]), [["app.ts", 42, "major"], ["app.ts", 42, "minor"]]);
  assert.match(plan.findings[1]!.body, /redacted/i);
  assert.equal(plan.blocked, true);

  const subsequent = (resolved: string[], prompted: Set<string>, severity: "major" | "minor") => planLocalReview({
    verdict: InspectorVerdictSchema.parse({ summary: "", resolved }), changedPaths: new Set(["app.ts"]),
    previous: plan.findings, prompted, blockingSeverity: severity,
  });
  const fingerprint = plan.findings[0]!.fingerprint;
  assert.equal(subsequent([fingerprint], new Set(), "major").blocked, true);
  const repaired = subsequent([fingerprint], new Set([fingerprint]), "major");
  assert.equal(repaired.blocked, false);
  assert.deepEqual(repaired.findings.map(f => f.severity), ["minor"]);
  assert.equal(subsequent([fingerprint], new Set([fingerprint]), "minor").blocked, true);
  const reRaised = planLocalReview({
    verdict: InspectorVerdictSchema.parse({
      summary: "", findings: [{ ...major, severity: "minor", line: 43 }, { ...major, path: "unrelated.ts" }],
      resolved: [fingerprint],
    }),
    changedPaths: new Set(["notes.ts"]), previous: plan.findings, prompted: new Set([fingerprint]), blockingSeverity: "major",
  });
  assert.equal(reRaised.blocked, true);
  assert.deepEqual(reRaised.findings.map(f => [f.fingerprint, f.line, f.severity]), [
    [fingerprint, 43, "major"],
    [plan.findings[1]!.fingerprint, 42, "minor"],
  ]);
});

test("Local Inspector skips when preview or review is off, even when Commands are denied", async () => {
  const input = preflight();
  for (const toggles of [{ preview: false }, { enabled: false }, { localReview: false }, { captured: false }]) {
    const result = await runCheck({
      ...input, policy: { checksEnabled: false, repoAllowlist: [] },
      localInspector: { ...input.localInspector!, ...toggles },
    });
    assert.equal(result.kind === "outcome" && result.outcome.status, "skipped");
  }
});

test("automatic Local Inspector holds before reserving when a live grant or captured consent is missing", async () => {
  const input = preflight();
  const local = { ...input.localInspector!, automatic: true, captured: true };
  for (const [grant, policy] of [
    [{ preview: false }, input.policy],
    [{ enabled: false }, input.policy],
    [{ localReview: false }, input.policy],
    [{ captured: false }, input.policy],
    [{}, { ...input.policy, checksEnabled: false }],
    [{}, { ...input.policy, repoAllowlist: [] as string[] }],
  ] as const) {
    const result = await runCheck({ ...input, policy, localInspector: { ...local, ...grant } });
    assert.equal(result.kind, "action_required");
    assert.equal(result.inspectorCondition, "permission");
    assert.equal(result.localInspector?.status, "blocked");
  }
});

test("Local Inspector blocks on denied Commands before claiming an execution or reviewing", async () => {
  const input = preflight();
  for (const { policy, reason } of [
    { policy: { checksEnabled: false, repoAllowlist: ["/fixture"] }, reason: /Workflow Commands are switched off/ },
    { policy: { checksEnabled: true, repoAllowlist: [] }, reason: /This repository is not on the workflow allowlist/ },
  ]) {
    const result = await runCheck({ ...input, policy,
      localInspector: { ...input.localInspector!, captured: true },
    });
    assert.equal(result.kind, "action_required");
    assert.equal(result.localInspector?.status, "blocked");
    assert.match(result.reason, reason);
  }
});

test("login recovery cannot skip Inspector after a grant or execution allowance is lost", async () => {
  const input = preflight();
  for (const enabled of [false, true]) {
    const result = await runCheck({
      ...input, command: { ...input.command!, onBudgetExhausted: "skip" },
      localInspector: { ...input.localInspector!, loginResumed: true, enabled },
      reserveRun: () => ({ granted: false, spent: 10 }),
    });
    assert.equal(result.kind, "action_required");
    assert.match(result.reason, enabled ? /allowance is exhausted/ : /permission lost/);
  }
});

test("Local Inspector handles Block and Skip for exhaustion and returns a missing-artifact reservation", async () => {
  const input = preflight();
  const cap = { ...input, reserveRun: () => ({ granted: false, spent: 10 }) };
  const blocked = await runCheck(cap);
  assert.equal(blocked.kind, "action_required");
  const skipped = await runCheck({ ...cap, command: { ...input.command!, onBudgetExhausted: "skip" } });
  assert.equal(skipped.kind === "outcome" && skipped.outcome.status, "budget_spent");
  const finding = { ...major, path: "app.ts", fingerprint: "a".repeat(12) };
  const skipCommand = { ...input.command!, onBudgetExhausted: "skip" } as const;
  const knownBlocker = await runCheck({ ...cap, command: skipCommand,
    localInspector: { ...input.localInspector!, previous: () => ({ findings: [finding] }) },
  });
  assert.equal(knownBlocker.kind, "action_required");
  assert.match(knownBlocker.reason, /blocking findings remain unresolved/);
  assert.partialDeepStrictEqual(knownBlocker.localInspector, { status: "blocked", findingCount: 1 });
  const advisory = await runCheck({ ...cap, command: skipCommand,
    localInspector: { ...input.localInspector!, previous: () => ({ findings: [{ ...finding, severity: "minor" }] }) },
  });
  assert.equal(advisory.kind === "outcome" && advisory.outcome.status, "budget_spent");
  let released = 0;
  const missing = await runCheck({
    ...input, reserveRun: () => ({ granted: true, spent: 0, release: () => { released++; } }),
  });
  assert.equal(missing.kind === "action_required" && missing.localInspector?.status, "blocked");
  assert.equal(released, 1);
});

test("Local Inspector uses the pinned diff and carries findings, while an oversized patch or provider error blocks", async t => {
  const root = tempDir("mission-local-inspector-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(root, "configuration"), "approved file before replacement\n");
  symlinkSync("configuration", join(root, "into-file"));
  writeFileSync(join(root, "into-link"), "original regular file\n");
  writeFileSync(join(root, "mode-only"), "contents stay the same\n");
  git("add", "configuration", "into-file", "into-link", "mode-only");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "app.ts"), "submitted code\n");
  writeFileSync(join(root, ".env"), "NEVER_IN_REVIEW_PROMPT");
  rmSync(join(root, "configuration"));
  mkdirSync(join(root, "configuration"));
  writeFileSync(join(root, "configuration", ".env"), "PRIVATE_CHILD_VALUE\n");
  writeFileSync(join(root, "configuration", "public settings"), "approved replacement child\u2028diff --git is file content\n");
  rmSync(join(root, "into-file"));
  writeFileSync(join(root, "into-file"), "replacement regular file\n");
  rmSync(join(root, "into-link"));
  symlinkSync("into-file", join(root, "into-link"));
  git("add", "-A");
  git("update-index", "--chmod=+x", "mode-only");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "submitted");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(root, "app.ts"), "post-capture content\n");

  const input = preflight();
  const previous = planLocalReview({ verdict: InspectorVerdictSchema.parse({ summary: "", findings: [major] }),
    changedPaths: new Set(["app.ts"]), previous: [], prompted: new Set(), blockingSeverity: "major" }).findings;
  let calls = 0;
  let releases = 0;
  const enabled: RunCheckInput = {
    ...input, cwd: root, repoRoot: root, headSha: head, policy: { checksEnabled: true, repoAllowlist: [root] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => { releases++; } }),
    localInspector: {
      ...input.localInspector!, hasArtifact: () => true, goal: "Fix the workflow", round: 2,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      previous: () => ({ findings: previous }),
      review: async prompt => {
        calls++;
        assert.match(prompt, /<run-goal>\nFix the workflow\n<\/run-goal>/);
        assert.match(prompt, /\+submitted code/);
        assert.match(prompt, new RegExp(previous[0]!.fingerprint));
        assert.match(prompt, /-approved file before replacement/);
        assert.match(prompt, /\+approved replacement child/);
        assert.match(prompt, /diff --git a\/into-file b\/into-file\ndeleted file mode 120000/);
        assert.match(prompt, /\+replacement regular file/);
        assert.match(prompt, /-original regular file/);
        assert.match(prompt, /diff --git a\/into-link b\/into-link\nnew file mode 120000/);
        assert.match(prompt, /diff --git a\/mode-only b\/mode-only\nold mode 100644\nnew mode 100755/);
        assert.doesNotMatch(prompt, /NEVER_IN_REVIEW_PROMPT|PRIVATE_CHILD_VALUE|configuration\/\.env|post-capture content/);
        return JSON.stringify({ summary: "", resolved: [previous[0]!.fingerprint] });
      },
    },
  };
  const result = await runCheck(enabled);
  assert.equal(result.kind === "outcome" && result.outcome.status, "passed");
  assert.equal(calls, 1);
  const failure = await runCheck({ ...enabled, localInspector: { ...enabled.localInspector!,
    review: async () => { throw new Error("provider unavailable"); },
  } });
  assert.equal(failure.kind === "action_required" && failure.localInspector?.status, "blocked");

  await t.test("propagates drain and releases the unspent reservation once", async () => {
    const { LiveRunDraining } = await import("../src/server/live-run.ts");
    const releasesBefore = releases;
    await assert.rejects(runCheck({ ...enabled, localInspector: { ...enabled.localInspector!,
      review: async () => { throw new LiveRunDraining(); },
    } }), LiveRunDraining);
    assert.equal(releases, releasesBefore + 1);
  });

  await t.test("blocks when the resolved head differs from the submitted head and releases the reservation", async () => {
    const callsBefore = calls;
    const releasesBefore = releases;
    const result = await runCheck({ ...enabled, headSha: base });
    assert.equal(result.kind, "action_required");
    assert.equal(result.localInspector?.status, "blocked");
    assert.match(result.reason, /could not resolve the submitted comparison/);
    assert.equal(calls, callsBefore, "the mismatched head must block before provider review");
    assert.equal(releases, releasesBefore + 1);
  });

  await t.test("accepts an unambiguous captured abbreviation even when a ref shadows it", async () => {
    const abbreviation = head.slice(0, 12);
    git("branch", abbreviation, base);
    const callsBefore = calls;
    const result = await runCheck({ ...enabled, headSha: abbreviation });
    assert.equal(result.kind, "outcome");
    assert.equal(result.outcome.status, "passed");
    assert.equal(calls, callsBefore + 1);
  });

  await t.test("blocks when a valid finding cannot be retained", async () => {
    const before = releases;
    const result = await runCheck({ ...enabled, localInspector: { ...enabled.localInspector!,
      previous: () => ({ findings: [] }),
      review: async () => JSON.stringify({ summary: "An issue remains", findings: [major] }),
      retain: findings => {
        assert.deepEqual(findings.map(({ path, severity, title }) => ({ path, severity, title })), [
          { path: "app.ts", severity: major.severity, title: major.title },
        ]);
        return [];
      },
    } });
    assert.equal(result.kind, "action_required");
    assert.equal(result.localInspector?.status, "blocked");
    assert.match(result.reason, /Local Inspector findings could not be retained/);
    assert.equal(releases, before, "a returned review uses one execution even if findings were not retained");
  });

  await t.test("charges a returned review whose verdict cannot be parsed", async () => {
    const before = releases;
    const result = await runCheck({ ...enabled, localInspector: { ...enabled.localInspector!,
      review: async () => "not a verdict",
    } });
    assert.equal(result.kind, "action_required");
    assert.equal(result.localInspector?.status, "blocked");
    assert.equal(releases, before);
  });

  await t.test("applies the Command severity and retains a minor finding on both pass and fail", async () => {
    const defaultCommand = emptyWorkflowCommandView("inspector");
    const cases = [
      { command: defaultCommand, threshold: "major", status: "passed" },
      { command: { ...defaultCommand, inspectorSeverity: "minor" }, threshold: "minor", status: "failed" },
    ] as const;
    const artifact: WorkflowCommandArtifactDescriptor = {
      id: "minor-finding", kind: "findings", captureState: "complete", availability: "retained",
      observedBytes: 128, retainedBytes: 128, droppedBytes: 0, sha256: null, unavailableReason: null,
    };
    for (const { command, threshold, status } of cases) {
      const retained: LocalInspectorFinding[] = [];
      const result = await runCheck({ ...enabled, command, localInspector: { ...enabled.localInspector!,
        previous: () => ({ findings: [] }),
        review: async () => JSON.stringify({ summary: "Advisory finding", findings: [minor] }),
        retain: findings => {
          retained.push(...findings);
          return [artifact];
        },
      } });
      assert.equal(result.kind, "outcome");
      assert.equal(result.outcome.status, status);
      assert.partialDeepStrictEqual(result.outcome.localInspector, { status, blockingSeverity: threshold, findingCount: 1 });
      assert.deepEqual(result.outcome.artifacts, [artifact]);
      assert.equal(retained.length, 1);
      assert.partialDeepStrictEqual(retained[0], { ...minor, path: "app.ts" });
    }
  });

  const prior = process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
  t.after(() => { if (prior === undefined) delete process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES; else process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = prior; });
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "16";
  const oversized = await runCheck(enabled);
  assert.match(oversized.kind === "action_required" ? oversized.reason : "", /diff exceeds the Inspector byte cap/);
  assert.equal(calls, 2);
  assert.equal(releases, 4);
});

test("Local Inspector on gpt-6.1-terra reviews 519,847, 597,452, 999,999 and 1,000,000 bytes and blocks 1,000,001", async t => {
  const root = tempDir("mission-local-inspector-cap-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keys = ["INSPECTOR_MAX_DIFF_BYTES", "MISSION_INSPECTOR_MAX_DIFF_BYTES", "FLEET_INSPECTOR_MAX_DIFF_BYTES", "HARNESS_INSPECTOR_MAX_DIFF_BYTES"];
  const saved = keys.map(key => [key, process.env[key]] as const);
  t.after(() => { for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  for (const key of keys) delete process.env[key];
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  const commit = (...args: string[]) => git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", ...args);
  git("init", "-q");
  writeFileSync(join(root, "README"), "base\n");
  git("add", "-A");
  commit("-m", "base");
  const base = git("rev-parse", "HEAD");
  // `pad` bytes of padding on the module's last line move the patch by exactly `pad` bytes.
  const body = "export const line = \"x\";\n".repeat(19_000);
  let head = "";
  const submit = (pad: number, amend: boolean) => {
    writeFileSync(join(root, "large.ts"), `${body}// ${"p".repeat(pad)}\n`);
    git("add", "-A");
    commit(...(amend ? ["--amend", "--no-edit"] : ["-m", "submitted"]));
    head = git("rev-parse", "HEAD");
  };
  // The patch bytes the stage counts: what follows the NUL-delimited raw section, read the same way.
  const patchBytes = () => {
    const out = execFileSync("git", ["-C", root, "diff", "--raw", "-z", "--patch", "--no-renames", "--no-ext-diff",
      "--no-textconv", "--no-color", "--no-relative", "--submodule=short", base, head, "--"], { maxBuffer: 64 * 1024 * 1024 });
    return out.length - (out.indexOf("\0\0") + 2);
  };

  const input = preflight();
  let reviewed = 0;
  const run = (model: string) => runCheck({
    ...input, cwd: root, repoRoot: root, headSha: head, policy: { checksEnabled: true, repoAllowlist: [root] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => {} }),
    localInspector: {
      ...input.localInspector!, hasArtifact: () => true, goal: "Add the large module", round: 1,
      resolveModel: async () => model,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      previous: () => ({ findings: [] }),
      review: async () => { reviewed++; return JSON.stringify({ summary: "", findings: [] }); },
    },
  });
  const blocked = (result: Awaited<ReturnType<typeof run>>) =>
    assert.match(result.kind === "action_required" ? result.reason : "", /diff exceeds the Inspector byte cap/);

  // Calibrate against Git's actual headers, then reproduce both captured patch sizes.
  submit(0, false);
  const unpaddedBytes = patchBytes();
  const model = "gpt-6.1-terra";
  const acceptedSizes = [519_847, 597_452, 999_999, 1_000_000];
  for (const bytes of acceptedSizes) {
    submit(bytes - unpaddedBytes, true);
    assert.equal(patchBytes(), bytes);
    blocked(await run("gpt-6-luna"));
    blocked(await run(model + "[200k]"));
    const result = await run(model);
    assert.equal(result.kind === "outcome" && result.outcome.status, "passed",
      result.kind === "action_required" ? result.reason : String(bytes));
  }
  assert.equal(reviewed, acceptedSizes.length, "only bare Terra reaches review");
  submit(1_000_001 - unpaddedBytes, true);
  assert.equal(patchBytes(), 1_000_001);
  blocked(await run(model));
  assert.equal(reviewed, acceptedSizes.length, "a 1,000,001-byte patch blocks before any review");
});

function preflight(): RunCheckInput {
  const unreachable = (): never => assert.fail("The stage must not dispatch");
  return {
    slot: "inspector", cwd: "/fixture", repoRoot: "/fixture", headSha: "b".repeat(40), publicationTreeOid: "c".repeat(40),
    command: emptyWorkflowCommandView("inspector"),
    policy: { checksEnabled: true, repoAllowlist: ["/fixture"] }, reserveRun: unreachable,
    localInspector: {
      preview: true, enabled: true, localReview: true, captured: undefined,
      hasArtifact: () => false, compare: async () => ({ head: "b".repeat(40), baseRef: "origin/main",
        baseTip: "a".repeat(40), mergeBase: "a".repeat(40), empty: false, error: null }),
      goal: "", round: 1, previous: () => ({ findings: [] }), review: unreachable, retain: () => [],
    },
  };
}

test("Local Inspector surfaces a Git patch read failure without trying a viable compact diff or prompting the provider", async t => {
  const root = tempDir("mission-inspector-read-failure-");
  const [base, head] = seedGitHistory(root, {
    files: { "app.ts": "before\n" },
    later: [{ message: "change app", files: { "app.ts": "after\n" } }],
  });
  assert.ok(base && head);
  const patches: string[][] = [];
  const exec = childProcess.execFile;
  const intercept = t.mock.method(childProcess, "execFile", (...args: Parameters<typeof exec>) => {
    const argv = args[1];
    if (argv?.includes(root) && argv.includes("--patch")) {
      patches.push([...argv]);
      // Only the ordinary patch loses its base. Listing paths and a compact
      // retry would both succeed against the real fixture repository.
      if (!argv.includes("--unified=0")) args[1] = argv.map(arg => arg === base ? "missing-base" : arg);
    }
    return exec(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { intercept.mock.restore(); syncBuiltinESMExports(); });
  const input = preflight();
  const prompts: string[] = [];
  let released = 0;
  const result = await runCheck({
    ...input, cwd: root, repoRoot: root, headSha: head, policy: { checksEnabled: true, repoAllowlist: [root] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => { released++; } }),
    localInspector: { ...input.localInspector!, hasArtifact: () => true,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      review: async prompt => { prompts.push(prompt); return JSON.stringify({ summary: "", findings: [] }); },
    },
  });
  assert.equal(result.kind, "action_required");
  assert.match(result.reason, /The submitted diff could not be read\. Verify local Git refs and resubmit/);
  assert.equal(patches.length, 1);
  assert.ok(!patches[0]!.includes("--unified=0"));
  assert.deepEqual(prompts, []);
  assert.equal(released, 1);
  const control = [...patches[0]!];
  control.splice(control.indexOf(base), 0, "--unified=0", "--inter-hunk-context=0");
  assert.match(execFileSync("git", control, { encoding: "utf8" }), /-before\n\+after/);
});

test("Local Inspector checks the compact aggregate one byte below, at and one byte above the cap across batches", async t => {
  const root = tempDir("mission-inspector-compact-cap-");
  // One excluded path forces literal pathspecs. The 33 allowed files require
  // two batches, and non-ASCII additions distinguish UTF-8 bytes from characters.
  const paths = Array.from({ length: 33 }, (_, i) => `file-${String(i).padStart(2, "0")}.ts`);
  const files = (value: string) => Object.fromEntries(paths.map(path =>
    [path, `unchanged start\n${value} ${path}\nunchanged end\n`]));
  const [base, head] = seedGitHistory(root, {
    config: { "core.excludesFile": "/dev/null", "diff.context": "3" },
    files: files("before"),
    later: [{ message: "change all files", files: { ...files("après"), ".env": "EXCLUDED_CONTENT\n" } }],
  });
  assert.ok(base && head);
  const patch = (batch: string[], compact: boolean) => execFileSync("git", [
    "-C", root, "diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
    ...(compact ? ["--unified=0", "--inter-hunk-context=0"] : []), base, head, "--", ...batch,
  ], { encoding: "utf8" });
  const batches = [paths.slice(0, 32), paths.slice(32)];
  const parts = batches.map(batch => patch(batch, true));
  const compact = parts.join("");
  const bytes = Buffer.byteLength(compact);
  assert.equal(compact.match(/^diff --git /gm)?.length, paths.length);
  assert.ok(parts.every(part => Buffer.byteLength(part) < bytes - 1));
  assert.ok(Buffer.byteLength(patch(paths, false)) > bytes + 1);

  const prior = process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
  t.after(() => {
    if (prior === undefined) delete process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
    else process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = prior;
  });
  const input = preflight();
  const prompts: string[] = [];
  for (const excess of [-1, 0, 1]) {
    process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = String(bytes - excess);
    const result = await runCheck({
      ...input, cwd: root, repoRoot: root, headSha: head, policy: { checksEnabled: true, repoAllowlist: [root] },
      reserveRun: () => ({ granted: true, spent: 0 }),
      localInspector: { ...input.localInspector!, hasArtifact: () => true,
        compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
        review: async prompt => { prompts.push(prompt); return JSON.stringify({ summary: "", findings: [] }); },
      },
    });
    if (excess <= 0) {
      assert.equal(result.kind, "outcome");
      assert.equal(result.outcome.status, "passed");
      assert.equal(prompts.length, excess + 2);
      assert.ok(prompts.at(-1)!.includes(compact), "the provider receives both complete compact batches");
      assert.doesNotMatch(prompts.at(-1)!, /EXCLUDED_CONTENT/);
    } else {
      assert.match(result.kind === "action_required" ? result.reason : "", /exceeds the Inspector byte cap/);
      assert.equal(prompts.length, 2, "the over-cap submission must not call the provider");
    }
  }
});

test("Local Inspector fits a deletion-heavy diff by removing only unchanged context, or blocks before review", async () => {
  const root = tempDir("mission-local-inspector-deletions-");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", maxBuffer: 2_000_000, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  const context = Array.from({ length: 1200 }, (_, i) => `unchanged ${i} ${"c".repeat(90)}\n`);
  const removed = Array.from({ length: 10_900 }, (_, i) => `retired ${i} ${"x".repeat(70)}\n`);
  writeFileSync(join(root, "large.ts"), context.map((line, i) =>
    line + (i % 6 ? "" : removed.slice(i / 6 * 55, i / 6 * 55 + 55).join(""))).join(""));
  writeFileSync(join(root, ".env"), "NEVER_IN_REVIEW_PROMPT\n");
  const base = commit();
  writeFileSync(join(root, "large.ts"), context.join("") + "added line\n");
  git("rm", "-q", ".env");
  const head = commit();
  assert.ok(Buffer.byteLength(git("diff", base, head, "--", "large.ts")) > 1_000_000);
  const input = preflight();
  let reviews = 0;
  const check = (model: string) => runCheck({
    ...input, cwd: root, repoRoot: root, headSha: head, policy: { checksEnabled: true, repoAllowlist: [root] },
    reserveRun: () => ({ granted: true, spent: 0 }),
    localInspector: { ...input.localInspector!, hasArtifact: () => true, resolveModel: async () => model,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      previous: () => ({ findings: [] }),
      review: async prompt => {
        reviews++;
        assert.doesNotMatch(prompt, /NEVER_IN_REVIEW_PROMPT/);
        assert.deepEqual(prompt.match(/^-retired .*$/gm), removed.map(line => "-" + line.trimEnd()));
        assert.match(prompt, /^\+added line$/m);
        return JSON.stringify({ summary: "", findings: [] });
      },
    },
  });
  const result = await check("gpt-6.1-terra");
  assert.equal(result.kind, "outcome");
  assert.equal(result.outcome.status, "passed");
  const blocked = await check("gpt-6-luna");
  assert.match(blocked.kind === "action_required" ? blocked.reason : "", /400000.*bytes/);
  assert.equal(reviews, 1);
});

test("reviewer retries a missing comparison once and requests restoration without passing or dispatching", async () => {
  const input = preflight();
  let comparisons = 0;
  const result = await runCheck({ ...input, reserveRun: () => ({ granted: true, spent: 0, release() {} }),
    localInspector: { ...input.localInspector!, automatic: true, reviewer: { evidence: "" }, captured: true,
      compare: async () => {
        comparisons++;
        return { ...await input.localInspector!.compare(), mergeBase: null, error: "private diagnostic" };
      } } });
  assert.equal(comparisons, 2);
  assert.equal(result.kind, "outcome");
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.localInspector?.status, "blocked");
  assert.match(result.outcome.output, /Restore missing comparison inputs/);
  assert.doesNotMatch(result.outcome.output, /private diagnostic/);
});

test("reviewer dispatches only after comparison recovery and sends hard size limits to the session", async () => {
  const input = preflight();
  const local = input.localInspector!;
  let comparisons = 0, calls = 0;
  const result = await runCheck({ ...input, reserveRun: () => ({ granted: true, spent: 0, release() {} }),
    localInspector: { ...local, automatic: true, reviewer: { evidence: "" }, captured: true, hasArtifact: () => true,
      compare: async () => ({ ...await local.compare(), error: ++comparisons === 1 ? "missing" : null }),
      serial: async review => {
        calls++;
        assert.equal(review.comparison.head, input.headSha);
        assert.equal(review.comparison.error, null);
        return { kind: "incomplete", reason: "unsplittable", gapIds: ["0011223344556677"] };
      } } });
  assert.equal(comparisons, 2);
  assert.equal(calls, 1);
  assert.equal(result.kind, "outcome");
  assert.equal(result.outcome.status, "failed");
  assert.match(result.outcome.output, /generated files.*Gap 001122334455/);
});

test("reviewer evidence separates skipped checks and inherited submissions, scrubs before clipping and bounds output", () => {
  const commit = "a".repeat(40);
  const content = "const secret = '" + "unsafe".repeat(100) + "'\ncompatibility test passed";
  const evidence = { reviewCommit: commit, artifacts: Array.from({ length: 100 }, (_, i) => ({
    id: String(i), ordinal: i, displayName: "log", caption: "Compatibility " + i, repositoryScope: "repo-01" as const,
    mimeType: "text/plain" as const, bytes: content.length, sha256: "b".repeat(64), content,
    inheritedFrom: { round: 3, submissionId: "older", repositoryFingerprint: "old" },
    availability: "retained" as const, prunedAt: null, createdAt: 1,
  })) };
  const packet = reviewerEvidence(evidence, [{ nodeId: "check", attemptId: "test", attempt: 1, slot: "typecheck",
    status: "budget_spent", command: ["echo", "disabled"], exitCode: null,
    outputTail: "-----BEGIN PRIVATE KEY-----\npartial-fixture", omittedBytes: 0,
    headSha: commit, note: "Skipped" }], 5);
  assert.match(packet, /budget_spent.*echo disabled/);
  assert.match(packet, /"round":3.*compatibility test passed/);
  assert.match(packet, /further evidence omitted/);
  assert.ok(Buffer.byteLength(packet) < 12100);
  assert.match(packet, /"output":"\[withheld\]"/);
  assert.doesNotMatch(packet, /unsafe|PRIVATE KEY|partial-fixture/);
});

test("automatic Local Inspector never refreshes snapshots for quota, capacity, deadline, authentication or provider failures", async () => {
  const input = preflight();
  const base = "1".repeat(40), head = "2".repeat(40), tree = "3".repeat(40);
  const cases = [
    ["deadline", /deadline elapsed/],
    ["authentication", /Refresh the configured provider login/],
    ["provider_unavailable", /provider unavailable/],
    ["quota", /internal planning or storage quota/],
    ["query_budget", /exceeded its repository query budget/],
    ["unsplittable", /smallest review input still exceeds the provider limit/],
    ["token_exhausted", /Check provider quota and submit again/],
  ] as const;
  for (const [reason, pattern] of cases) {
    const result = await runCheck({
      ...input,
      headSha: head,
      publicationTreeOid: tree,
      policy: { checksEnabled: true, repoAllowlist: ["/fixture"] },
      reserveRun: () => ({ granted: true, spent: 0, release: () => {} }),
      localInspector: {
        ...input.localInspector!,
        automatic: true,
        captured: true,
        hasArtifact: () => true,
        compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
        serial: async () => ({ kind: "incomplete" as const, reason, gapIds: ["deadbeef12345678"] }),
      },
    });
    assert.equal(result.kind, "action_required");
    assert.match(result.reason, pattern);
    assert.ok(!result.retryInspectorSnapshot);
    assert.match(result.reason, /Gap deadbeef1234\./);
  }
});

test("a named snapshot refusal requests recapture only for automatic incompatible or object gaps", async () => {
  const input = preflight();
  const snapshot = { check: "synthetic_read" as const, gapId: "deadbeef1234", synthetic: true, headMoved: false };
  for (const [reason, automatic, retry] of [
    ["incompatible", true, true], ["object", true, true], ["incompatible", false, false],
    ["deadline", true, false], ["quota", true, false], ["authentication", true, false],
    ["capacity", true, false], ["provider_unavailable", true, false],
  ] as const) {
    const result = await runCheck({
      ...input, reserveRun: () => ({ granted: true, spent: 0, release() {} }),
      localInspector: {
        ...input.localInspector!, automatic, captured: true, hasArtifact: () => true,
        serial: async () => ({ kind: "incomplete", reason, gapIds: ["deadbeef12345678"], snapshot }),
      },
    });
    assert.equal(result.kind, "action_required");
    assert.deepEqual(result.inspectorSnapshot, snapshot, reason);
    assert.equal(result.retryInspectorSnapshot, retry, reason);
    assert.ok(result.reason.includes("(" + reason + "). Check synthetic_read failed."));
  }
});

test("the active Gemini Local Inspector leaves repository-reading Personas on Claude Code or Codex", () => {
  assert.equal(personaRepositoryProviderRefusal(),
    "Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only). Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.");
});

test("automatic Local Inspector replaces opaque capability errors with actionable Gemini diagnostics", async () => {
  const input = preflight();
  const base = "1".repeat(40), head = "2".repeat(40), tree = "3".repeat(40);
  const repair = localInspectorCapabilityDiagnostic("missing_binary", "gemini", "headless");
  const result = await runCheck({
    ...input,
    headSha: head,
    publicationTreeOid: tree,
    policy: { checksEnabled: true, repoAllowlist: ["/fixture"] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => {} }),
    localInspector: {
      ...input.localInspector!,
      automatic: true,
      captured: true,
      hasArtifact: () => true,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      serial: async () => ({
        kind: "incomplete" as const,
        reason: "capability",
        gapIds: ["deadbeef12345678"],
        repair,
      }),
    },
  });
  assert.equal(result.kind, "action_required");
  assert.match(result.reason, /Gemini.*Settings > Models/);
  assert.match(result.reason, /Merge remains on hold\. Gap deadbeef1234\./);
  assert.doesNotMatch(result.reason, /Check the missing evidence and submit a fresh snapshot/);
});

test("automatic Local Inspector uses structured provider identity for authentication diagnostics instead of text sniffing", async () => {
  const input = preflight();
  const base = "1".repeat(40), head = "2".repeat(40), tree = "3".repeat(40);
  // Deliberately omits "Gemini", "Antigravity", and "agy" to prove selection uses structured `provider`.
  const customGeminiRepair = "Account credentials were rejected. Re-authenticate in your terminal and retry.";
  const geminiResult = await runCheck({
    ...input,
    headSha: head,
    publicationTreeOid: tree,
    policy: { checksEnabled: true, repoAllowlist: ["/fixture"] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => {} }),
    localInspector: {
      ...input.localInspector!,
      automatic: true,
      captured: true,
      hasArtifact: () => true,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      serial: async () => ({
        kind: "incomplete" as const,
        reason: "authentication",
        provider: "gemini",
        gapIds: ["deadbeef12345678"],
        repair: customGeminiRepair,
      }),
    },
  });
  assert.equal(geminiResult.kind, "action_required");
  assert.ok(geminiResult.reason.includes(customGeminiRepair));
  assert.doesNotMatch(geminiResult.reason, /Refresh the configured provider login and submit again/);

  const codexResult = await runCheck({
    ...input,
    headSha: head,
    publicationTreeOid: tree,
    policy: { checksEnabled: true, repoAllowlist: ["/fixture"] },
    reserveRun: () => ({ granted: true, spent: 0, release: () => {} }),
    localInspector: {
      ...input.localInspector!,
      automatic: true,
      captured: true,
      hasArtifact: () => true,
      compare: async () => ({ head, mergeBase: base, baseRef: "origin/main", baseTip: base, empty: false, error: null }),
      serial: async () => ({
        kind: "incomplete" as const,
        reason: "authentication",
        provider: "codex",
        gapIds: ["deadbeef12345678"],
        repair: "Sign in to Codex, then retry.",
      }),
    },
  });
  assert.equal(codexResult.kind, "action_required");
  assert.match(codexResult.reason, /Refresh the configured provider login and submit again/);
});
