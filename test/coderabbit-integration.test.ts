// Drive YAML/allowance precedence, typed tuning and pinned Git identity with no vendor calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync, existsSync } from "node:fs";
import { join } from "node:path";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { defaultWorkflowCommandMaxRuns, emptyWorkflowCommandView, WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS, type CodeRabbitComparison, type WorkflowCommandOutputPage } from "../src/shared/workflow.ts";
import type { RunCheckInput, CheckRunDeps } from "../src/server/workflows/checks.ts";
import { withProcessEnv } from "./helpers/process-env.ts";
import { tempDir } from "./temp-root.mjs";
const home=tempDir("mc-cr-integration-");process.env.MISSION_HOME=home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
const { runCheck }=await import("../src/server/workflows/checks.ts");
const { LiveRunDraining }=await import("../src/server/live-run.ts");
const { codeRabbitReadiness, resolveCodeRabbitComparison }=await import("../src/server/workflows/coderabbit.ts");
const { reviewChangedPaths }=await import("../src/server/workflows/review-comparison.ts");
const { CODERABBIT_OPERATOR_ACTION }=await import("../src/server/workflows/coderabbit-result.ts");
const { parseCodeRabbitConfig }=await import("../src/server/workflows/coderabbit-config.ts");
const { WorkflowCommandArtifactService }=await import("../src/server/workflows/command-artifacts.ts");
const { WorkflowCommandManager }=await import("../src/server/workflows/commands.ts");
const { Registry }=await import("../src/server/registry.ts");
const { BUILTIN_WORKFLOWS }=await import("../src/server/workflows/builtin-workflows.ts");
const { stubRun }=await import("../src/server/util/exec.ts");
const { closeDb, openDb }=await import("../src/server/db.ts");
const { ensureToken }=await import("../src/shared/harness-runtime.mjs");
const { WorkflowCheckOutcomeSchema }=await import("../src/shared/protocol.ts");
const enabled=parseCodeRabbitConfig(Buffer.from('reviews: {auto_review: {enabled: true}}'));
const comparison:CodeRabbitComparison={interpreterVersion:1,yaml:enabled,head:"a".repeat(40),baseTip:"b".repeat(40),mergeBase:"c".repeat(40),baseRef:"main",severity:"major",maxRuns:10,timeoutMs:2700000,ruleRevision:1,empty:false,error:null,command:["coderabbit","review","--deep"]};
const summary={comparison,status:"complete" as const,counts:{critical:0,major:0,minor:1,trivial:0,info:0,none:0},titles:["minor advisory"],diagnostic:"Complete review"};
const cleanReview = { ...summary, counts: { ...summary.counts, minor: 0 }, titles: [] };
const input=():RunCheckInput=>({slot:"coderabbit",command:emptyWorkflowCommandView("coderabbit"),policy:{checksEnabled:true,repoAllowlist:["/repo"]},reserveRun:()=>({granted:true,spent:0}),cwd:"/repo",repoRoot:"/repo",headSha:comparison.head,coderabbit:{yaml:enabled,dirty:false,comparison:async()=>comparison}});
const deps=():CheckRunDeps=>({codeRabbitProbe:async()=>({command:"/fake/coderabbit",env:{HOME:home},error:null}),execute:async()=>({kind:"exited",exitCode:0,output:"",truncatedBytes:0,review:summary})});

test("CodeRabbit returns its run reservation and propagates expiry before launch", async (t) => {
  const release = t.mock.fn();
  const refusal = new LiveRunDraining();
  const settings = input();
  settings.reserveRun = () => ({ granted: true, spent: 0, release });
  await assert.rejects(runCheck(settings, {
    ...deps(),
    execute: async () => { throw refusal; },
  }), (error: unknown) => error === refusal);
  assert.equal(release.mock.callCount(), 1);
});

test("the real CodeRabbit probe hands a scrubbed managed environment to the review child", async () => {
 const bin = join(home, "coderabbit-env-fixture");
 const log = join(home, "coderabbit-env-records.jsonl");
 const secretNames = ["GITHUB_TOKEN", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "INNOCENT", "QUOTING"];
 const names = [...secretNames,
  "HOME", "FLEET_HOME", "HARNESS_HOME", "HTTP_PROXY", "LANG", "CODERABBIT_CLI_DISABLE_AUTO_UPDATE", "CR_CLI_AUTH_TIMEOUT"];
 writeFileSync(bin, `#!${process.execPath}\nconst fs=require('node:fs');
const names=${JSON.stringify(names)};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),env:Object.fromEntries(names.map(name=>[name,process.env[name]??null])),stateHome:process.env.MISSION_HOME??null,stateExists:!!process.env.MISSION_HOME&&fs.existsSync(process.env.MISSION_HOME)})+'\\n');
console.log(process.argv[2]==='--version'?'0.9.1':JSON.stringify({type:'status',authenticated:true}));\n`, { mode: 0o700 });
 const token = ensureToken();
 await withProcessEnv({ MISSION_CODERABBIT_BIN: bin, HOME: home, GITHUB_TOKEN: "fixture-github",
  ANTHROPIC_API_KEY: "fixture-anthropic", AWS_SECRET_ACCESS_KEY: "fixture-aws", INNOCENT: token,
  QUOTING: `Bearer ${token}`, FLEET_HOME: "/fixture-fleet", HARNESS_HOME: "/fixture-harness",
  HTTP_PROXY: "http://fixture-proxy.invalid", LANG: "en_US.UTF-8",
  CODERABBIT_CLI_DISABLE_AUTO_UPDATE: "false", CR_CLI_AUTH_TIMEOUT: "99999" }, async () => {
  const result = await runCheck(input(), { execute: async request => {
   execFileSync(request.command[0]!, request.command.slice(1), { env: request.env, encoding: "utf8" });
   return { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0, review: summary };
  } });
  assert.equal(result.kind, "outcome");
 });
 const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
 assert.deepEqual(calls.map(call => call.args[0]), ["--version", "auth", "review"]);
 for (const call of calls) {
  for (const name of secretNames) assert.equal(call.env[name], null, `${name} reached ${call.args[0]}`);
  assert.equal(call.env.FLEET_HOME, null); assert.equal(call.env.HARNESS_HOME, null);
  assert.equal(call.env.HOME, home); assert.equal(call.env.HTTP_PROXY, "http://fixture-proxy.invalid");
  assert.equal(call.env.LANG, "en_US.UTF-8"); assert.equal(call.env.CODERABBIT_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(call.env.CR_CLI_AUTH_TIMEOUT, "5000");
 }
 assert.equal(calls[0].stateExists, true);
 assert.equal(calls[1].stateExists, true);
 assert.equal(calls[1].stateHome, calls[0].stateHome);
 assert.equal(existsSync(calls[0].stateHome), false, "probe state must be cleaned up");
 assert.equal(calls[2].stateHome, null, "the executor must not inherit the deleted probe home");
});
test("YAML true needs no catalog override and defaults to ten runs and 45 minutes",async()=>{
 const i=input();assert.equal(i.command!.maxRuns,10);assert.equal(i.command!.overrides.length,0);
 const d=deps();let called=0;d.execute=async(request)=>{called++;assert.equal(request.timeoutMs,2700000);assert.equal(request.headSha,comparison.head);assert.deepEqual(request.command,["/fake/coderabbit","review","--deep","--agent","--gate","major","--committed","--base-commit",comparison.mergeBase!]);return {kind:"exited",exitCode:0,output:"",truncatedBytes:0,review:summary};};
 const r=await runCheck(i,d);assert.equal(r.kind,"outcome");if(r.kind==="outcome"){assert.equal(r.outcome.status,"passed");assert.equal(r.outcome.review!.remainingRuns,9);}assert.equal(called,1);
});
test("CodeRabbit reuse requires an exact comparison and respects --fresh", async (t) => {
  const fresh = { ...comparison, command: ["coderabbit", "review", "--fresh"] };
  const cases = [
    { name: "identical comparison reuses the pass", prior: comparison, current: { ...comparison }, runs: 0 },
    { name: "changed head executes a fresh review", prior: comparison, current: { ...comparison, head: "d".repeat(40) }, runs: 1 },
    { name: "changed severity executes a fresh review", prior: comparison, current: { ...comparison, severity: "minor" as const }, runs: 1 },
    { name: "current --fresh executes after an ordinary clean review", prior: comparison, current: fresh, runs: 1 },
    { name: "--fresh executes even on an identical comparison", prior: fresh, current: fresh, runs: 1 },
  ];
  for (const { name, prior, current, runs } of cases) {
    await t.test(name, async (caseTest) => {
      const i = input();
      i.coderabbit!.priorCleanReview = { attemptId: "prior-clean-review", review: { ...cleanReview, comparison: prior } };
      i.coderabbit!.comparison = async () => current;
      const probe = caseTest.mock.fn(deps().codeRabbitProbe!);
      const review = {
        ...summary,
        comparison: current,
        counts: { ...cleanReview.counts, major: 1 },
        titles: ["Fresh major finding"],
      };
      const execute = caseTest.mock.fn<NonNullable<CheckRunDeps["execute"]>>(async () => ({
        kind: "exited", exitCode: 2, output: '{"type":"finding","severity":"major","comment":"fresh review output"}', truncatedBytes: 0, review,
      }));
      const result = await runCheck(i, { codeRabbitProbe: probe, execute });

      assert.equal(result.kind, "outcome");
      assert.equal(probe.mock.callCount(), runs);
      assert.equal(execute.mock.callCount(), runs);
      if (runs === 0) {
        assert.equal(result.outcome.status, "passed");
        assert.match(result.outcome.note, /Reused complete CodeRabbit review/);
      } else {
        const request = execute.mock.calls[0]!.arguments[0];
        assert.deepEqual(request.coderabbit, current);
        assert.equal(request.command.includes("--fresh"), current.command?.includes("--fresh") ?? false);
        assert.equal(result.outcome.status, "failed");
        assert.equal(result.outcome.exitCode, 2);
        assert.equal(result.outcome.output, '{"type":"finding","severity":"major","comment":"fresh review output"}');
        assert.deepEqual(result.outcome.review, { ...review, remainingRuns: 9 });
      }
    });
  }
});
const reuseFailures: Array<{
  name: string;
  configure: (i: RunCheckInput) => void;
  reason: RegExp;
  lookups?: number;
}> = [
  {
    name: "dirty submission",
    configure: (i) => { i.coderabbit!.dirty = true; },
    reason: /uncommitted changes without a review snapshot/,
  },
  {
    name: "rejected comparison lookup",
    configure: (i) => { i.coderabbit!.comparison = async () => { throw new Error("fixture lookup failed"); }; },
    reason: /could not establish a complete review/,
    lookups: 1,
  },
  {
    name: "active vendor wait",
    configure: (i) => { i.coderabbit!.retryAt = Date.now() + 60_000; },
    reason: /CodeRabbit vendor wait is active until .* Retry after that time/,
  },
  {
    name: "denied repository policy",
    configure: (i) => { i.policy.repoAllowlist = []; },
    reason: /This repository is not on the workflow allowlist/,
  },
  {
    name: "uncommitted review configuration",
    configure: (i) => { i.coderabbit!.yaml = { ...enabled, committed: false }; },
    reason: /The captured \.coderabbit\.yaml is not the one in the reviewed commit/,
  },
];

for (const { name, configure, reason, lookups = 0 } of reuseFailures) {
  test(`CodeRabbit blocks even with a prior clean review when preflight finds ${name}`, async (t) => {
    const i = input();
    configure(i);
    const candidate = i.coderabbit!;
    const lookup = t.mock.fn(candidate.comparison);
    candidate.comparison = lookup;
    candidate.priorCleanReview = { attemptId: "prior-clean-review", review: cleanReview };
    const d = deps();
    const probe = t.mock.fn(d.codeRabbitProbe!);
    const execute = t.mock.fn(d.execute!);
    const result = await runCheck(i, { ...d, codeRabbitProbe: probe, execute });

    assert.equal(result.kind, "action_required");
    assert.match(result.reason, reason);
    assert.equal(result.review?.status, "incomplete");
    assert.equal(lookup.mock.callCount(), lookups);
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });
}
test("eight long finding titles still produce a schema-valid outcome for Persona evidence",async()=>{
 const r=await runCheck(input(),{...deps(),execute:async()=>({kind:"exited",exitCode:2,output:"",truncatedBytes:0,
  review:{...summary,counts:{...summary.counts,major:8},titles:Array.from({length:8},(_,i)=>`${i}: ${"x".repeat(246)}`)}})});
 assert.equal(r.kind,"outcome");
 if(r.kind==="outcome")assert.equal(WorkflowCheckOutcomeSchema.safeParse(r.outcome).success,true);
});
test("skipped and blocked review summaries without a Command view use shared CodeRabbit defaults", async () => {
 for (const state of ["skipped", "blocked"] as const) {
  const i = input(); i.command = null;
  if (state === "skipped") i.coderabbit!.yaml = parseCodeRabbitConfig(Buffer.from("reviews: {auto_review: {enabled: false}}"));
  else i.policy.checksEnabled = false;
  const r = await runCheck(i, { codeRabbitProbe: async () => { throw new Error("must not probe"); },
   execute: async () => { throw new Error("must not execute"); } });
  const review = r.kind === "outcome" ? r.outcome.review : r.kind === "action_required" ? r.review : null;
  assert.ok(review);
  assert.equal(review.comparison.maxRuns, defaultWorkflowCommandMaxRuns("coderabbit"));
  assert.equal(review.comparison.timeoutMs, WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS.coderabbit);
  if (state === "skipped") {
   assert.equal(r.kind, "outcome"); assert.equal(review.status, "skipped");
  } else {
   assert.equal(r.kind, "action_required"); assert.equal(review.status, "incomplete");
   assert.equal(review.remainingRuns, defaultWorkflowCommandMaxRuns("coderabbit"));
  }
 }
});
test("opt-out/invalid YAML skip with warning before trust/budget/probe/execute; invalid exposes error",async()=>{
 for(const source of ["reviews: {auto_review: {enabled: false}}","reviews: ["]) {
  const i=input();i.coderabbit!.yaml=parseCodeRabbitConfig(Buffer.from(source));i.policy.checksEnabled=false;i.reserveRun=()=>{throw new Error("must not reserve");};
  const r=await runCheck(i,{codeRabbitProbe:async()=>{throw new Error("must not probe");},execute:async()=>{throw new Error("must not execute");}});
  assert.equal(r.kind,"outcome");if(r.kind==="outcome"){assert.equal(r.outcome.status,"skipped");assert.ok(r.outcome.warning);if(source.endsWith("["))assert.ok(r.outcome.diagnosticError);}
 }
});
test("exhausted allowance skips before missing runtime/trust/tool, regardless of generic block policy",async()=>{
 const i=input();i.command!.onBudgetExhausted="block";i.policy.checksEnabled=false;i.reserveRun=()=>({granted:false,spent:10});
 const r=await runCheck(i,{codeRabbitProbe:async()=>{throw new Error("must not probe");}});assert.equal(r.kind,"outcome");if(r.kind==="outcome"){assert.equal(r.outcome.status,"budget_spent");assert.equal(r.outcome.review!.remainingRuns,0);assert.match(r.outcome.warning!,/10\/10/);}
});
for(const [name,change] of [
 ["missing tool",(i:RunCheckInput,d:CheckRunDeps)=>{d.codeRabbitProbe=async()=>({error:"CLI absent"});}],
 ["trust denied",(i:RunCheckInput)=>{i.policy.checksEnabled=false;}],
 ["ambiguous base",(i:RunCheckInput)=>{i.coderabbit!.comparison=async()=>({...comparison,error:"ambiguous base"});}],
 ["corrupt frozen comparison",(i:RunCheckInput)=>{i.coderabbit!.comparison=async()=>{throw new Error("corrupt comparison metadata");};}],
 ["vendor action required",(_i:RunCheckInput,d:CheckRunDeps)=>{d.execute=async()=>({kind:"exited",exitCode:1,output:"",truncatedBytes:0,review:{...summary,status:"incomplete",diagnostic:CODERABBIT_OPERATOR_ACTION}});}],
 ["timeout or cancellation",(_i:RunCheckInput,d:CheckRunDeps)=>{d.execute=async()=>({kind:"infrastructure",reason:"timeout"});}],
] as const) test(`${name} blocks with visible error/Setup action, never a repair verdict`,async()=>{
 const i=input(),d=deps();change(i,d);const r=await runCheck(i,d);assert.equal(r.kind,"action_required");if(r.kind==="action_required"){assert.equal(r.setup,true);assert.match(r.reason,/Error:.*Settings > Setup/);}
});
for(const [name,change,remedy] of [
 ["dirty content without a review snapshot",(i:RunCheckInput)=>{i.coderabbit!.dirty=true;},/without a review snapshot\. Submit again so Mission Control captures one\.$/],
 ["config.ts absent from the reviewed commit",(i:RunCheckInput)=>{i.coderabbit!.yaml={...enabled,source:".coderabbit.config.ts",committed:false};},/The captured \.coderabbit\.config\.ts is not the one in the reviewed commit\. Make sure \.coderabbit\.config\.ts is not ignored, then submit again\.$/],
 ["YAML absent from the reviewed commit",(i:RunCheckInput)=>{i.coderabbit!.yaml={...enabled,committed:false};},/not the one in the reviewed commit\. Make sure \.coderabbit\.yaml is not ignored, then submit again\.$/],
] as const) test(`${name} blocks before any probe with its own remedy, never Setup`,async()=>{
 const i=input(),d=deps();change(i);d.codeRabbitProbe=async()=>{throw new Error("must not probe");};d.execute=async()=>{throw new Error("must not execute");};
 const r=await runCheck(i,d);assert.equal(r.kind,"action_required");
 if(r.kind==="action_required"){assert.equal(r.setup,undefined);assert.doesNotMatch(r.reason,/Settings > Setup/);assert.match(r.reason,remedy);}
});
test("CodeRabbit supervisor startup deadlines return the allowance and offer retry without Setup", async (t) => {
 const { spawnCheckProcess } = await import("../src/server/workflows/check-spawn.ts");
 for (const limits of [{ readyMs: 1, timeoutMs: 60_000 }, { timeoutMs: 1 }]) {
  const release = t.mock.fn();
  const result = await runCheck({ ...input(), reserveRun: () => ({ granted: true, spent: 0, release }) }, {
   ...deps(),
   execute: async ({ command }) => {
    const outcome = await spawnCheckProcess({
     attemptId: "coderabbit-startup", cwd: home, env: {}, command, ...limits,
    });
    assert.equal(outcome.supervisor, null);
    assert.equal(outcome.emptiness, "empty");
    return outcome.result;
   },
  });
  assert.equal(release.mock.callCount(), 1);
  assert.equal(result.kind, "action_required");
  assert.equal(result.setup, undefined);
  assert.match(result.reason, /supervisor did not start within .*Retry when the machine is less busy/);
  assert.doesNotMatch(result.reason, /Settings|retained CodeRabbit output/);
 }
});
test("a review that ran but returned an unusable result points at its output, not Setup",async()=>{
 for(const review of [{...summary,status:"incomplete" as const,diagnostic:"Invalid CodeRabbit completion/gate"},{...summary,status:"incomplete" as const,diagnostic:"CodeRabbit review coverage disagrees with the pinned comparison"}]){
  const d=deps();d.execute=async()=>({kind:"exited",exitCode:0,output:"",truncatedBytes:0,review});
  const r=await runCheck(input(),d);assert.equal(r.kind,"action_required");
  if(r.kind==="action_required"){assert.equal(r.setup,undefined);assert.doesNotMatch(r.reason,/Settings > Setup/);assert.match(r.reason,/^Error: .*Inspect this attempt's retained CodeRabbit output\.$/);}
 }
});
test("prelaunch failures release allowance, completed findings fail and keep all artifacts",async()=>{
 const i=input();let releases=0;i.reserveRun=()=>({granted:true,spent:9,release:()=>{releases++;}});
 await runCheck(i,{...deps(),codeRabbitProbe:async()=>({error:"login required"})});assert.equal(releases,1);
 const r=await runCheck(i,{...deps(),execute:async()=>({kind:"exited",exitCode:2,output:"",truncatedBytes:99,review:{...summary,counts:{...summary.counts,major:1}}})});
 assert.equal(releases,1);assert.equal(r.kind,"outcome");if(r.kind==="outcome"){assert.equal(r.outcome.status,"failed");assert.equal(r.outcome.review!.remainingRuns,0);}
});
test("bounded readiness refuses old/missing/malformed/unauthenticated status and accepts official status shape",async()=>{
 for(const mode of ["old","failure","unknown","signed-out","ready"]) {
  const seen:string[][]=[];const result=await codeRabbitReadiness(async(args)=>{seen.push(args);return stubRun({code:mode==="failure"?1:0,stderr:"sensitive must not surface",stdout:args[0]==="--version" ? mode==="old"?"0.9.0":"0.9.1" : mode==="unknown"?"{}":JSON.stringify({type:"status",phase:"auth",authenticated:mode!=="signed-out"})});});
  assert.equal(result===null,mode==="ready");assert.ok(!result?.includes("sensitive"));assert.equal(seen.length,mode==="old"||mode==="failure"?1:2);
 }
});
function repo(name:string) {
 mkdirSync(join(home,name));const root=realpathSync(join(home,name));const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8"}).trim();
 const base=seedGitRepo(root,{branch:"main",files:{file:`base ${name}`},email:"fixture@example.com",name:"Fixture",config:{"commit.gpgsign":"false"}});
 git("update-ref","refs/remotes/origin/main",base);git("symbolic-ref","refs/remotes/origin/HEAD","refs/remotes/origin/main");git("checkout","-qb","feature");writeFileSync(join(root,"file"),`changed ${name}`);git("commit","-qam","change");return{root,base,git};
}
test("observed default base and full head resolve in correct repo; retries freeze comparison across ref movement",async()=>{
 const first=repo("one"),second=repo("two");assert.notEqual(first.base,second.base);
 for(const f of [first,second]) {
  const command=emptyWorkflowCommandView("coderabbit");const c=await resolveCodeRabbitComparison({repoRoot:f.root,headSha:f.git("rev-parse","--short","HEAD"),yaml:enabled,command});
  assert.equal(c.head,f.git("rev-parse","HEAD"));assert.equal(c.baseTip,f.base);assert.equal(c.mergeBase,f.base);assert.equal(c.empty,false);
  assert.deepEqual(c.command, ["coderabbit", "review", "--deep"]);
  // The engine regression separately pins durable retries; this boundary resolves new submissions.
  f.git("update-ref","refs/remotes/origin/main",c.head!);assert.equal(c.baseTip,f.base);
  const refreshed=await resolveCodeRabbitComparison({repoRoot:f.root,headSha:c.head,yaml:enabled,command});assert.equal(refreshed.empty,true);
 }
});
test("changed paths come from git: renames and deletions are allowed, only head paths are required",async()=>{
 const f=repo("changed-paths");
 // `file` is modified by the fixture. Add, rename and delete beyond it, with names git would quote.
 writeFileSync(join(f.root,"keep me.txt"),"kept\n");writeFileSync(join(f.root,"to-delete"),"gone soon\n");writeFileSync(join(f.root,"old-name.ts"),"export const renamed = 1;\n");
 f.git("add",".");f.git("commit","-qm","more base");const mergeBase=f.git("rev-parse","HEAD");
 f.git("mv","old-name.ts","new-name.ts");f.git("rm","-q","to-delete");writeFileSync(join(f.root,"caf\u00e9\nline.md"),"unicode and newline\n");writeFileSync(join(f.root,"keep me.txt"),"edited\n");
 f.git("add",".");f.git("commit","-qm","rename delete add");const head=f.git("rev-parse","HEAD");
 const paths=await reviewChangedPaths(f.root,mergeBase,head);
 assert.deepEqual([...paths.required].sort(),["caf\u00e9\nline.md","keep me.txt","new-name.ts"]);
 assert.deepEqual([...paths.allowed].sort(),["caf\u00e9\nline.md","keep me.txt","new-name.ts","old-name.ts","to-delete"]);
 assert.deepEqual(await reviewChangedPaths(f.root,head,head),{required:[],allowed:[]});
 await assert.rejects(reviewChangedPaths(f.root,"main",head),/not pinned to full commits/);
 await assert.rejects(reviewChangedPaths(f.root,"f".repeat(40),head),/could not be listed/);
});
test("missing origin/HEAD requires explicit base tuning and resolves its tip and merge-base",async()=>{
 const f=repo("explicit-base"),head=f.git("rev-parse","HEAD");
 f.git("symbolic-ref","--delete","refs/remotes/origin/HEAD");
 // Diverge the configured base so its tip cannot be mistaken for the merge-base
 // or the still-present origin/main. No remote access is needed to resolve it.
 f.git("checkout","-qb","review-base",f.base);
 writeFileSync(join(f.root,"base-only"),"advance the configured base\n");
 f.git("add",".");f.git("commit","-qm","advance review base");
 const baseTip=f.git("rev-parse","HEAD");f.git("checkout","-q","feature");
 assert.notEqual(baseTip,f.base);
 const command=emptyWorkflowCommandView("coderabbit");
 const unresolved=await resolveCodeRabbitComparison({repoRoot:f.root,headSha:head,yaml:enabled,command});
 assert.equal(unresolved.head,head);
 assert.match(unresolved.error!,/explicit baseRef/);
 assert.equal(unresolved.baseTip,null);assert.equal(unresolved.mergeBase,null);
 command.overrides=[{repoRoot:f.root,command:[],review:{kind:"coderabbit",baseRef:"review-base",severity:"minor"}}];
 const resolved=await resolveCodeRabbitComparison({repoRoot:f.root,headSha:head,yaml:enabled,command});
 assert.equal(resolved.error,null);assert.equal(resolved.baseRef,"review-base");
 assert.equal(resolved.baseTip,baseTip);assert.equal(resolved.mergeBase,f.base);
 assert.equal(resolved.head,head);assert.equal(resolved.severity,"minor");assert.equal(resolved.empty,false);
});
test("CodeRabbit command tuning persists and resolves repository override, global default, then built-in default", async () => {
 const f=repo("catalog");const manager=new WorkflowCommandManager(new Registry());let view=manager.get("coderabbit")!;
 const defaultCommand = ["coderabbit", "review", "--fresh"];
 const repoCommand = ["coderabbit", "review", "--deep", "Review transaction boundaries"];
 const saved=manager.replace("coderabbit",{expectedRevision:view.revision,defaultCommand,overrides:[{repoRoot:f.root,command:[],review:{kind:"coderabbit",baseRef:"main",severity:"minor",command:repoCommand}}],maxRuns:10,timeoutMs:null,onUnavailable:"skip",onBudgetExhausted:"block"});assert.ok(saved.ok);
 view=manager.get("coderabbit")!;assert.equal(view.overrides[0]!.review!.severity,"minor");assert.equal(view.onUnavailable,"block");assert.equal(view.onBudgetExhausted,"skip");
 manager.saveLegacyConfig([],()=>{});assert.deepEqual(manager.get("coderabbit"),view);
 const resolve = (command: typeof view) => resolveCodeRabbitComparison({ repoRoot: f.root, headSha: f.git("rev-parse", "HEAD"), yaml: enabled, command });
 assert.deepEqual((await resolve(view)).command, repoCommand);
 for (const invalid of [["danger"], ["coderabbit", "review", "--base", "main"], ["coderabbit", "review", "--use-credits"]]) {
  assert.equal(manager.replace("coderabbit", {...view, expectedRevision: view.revision, defaultCommand: invalid}).ok, false);
  const rule = view.overrides[0]!;
  assert.equal(manager.replace("coderabbit", {...view, expectedRevision: view.revision,
   overrides: [{ ...rule, review: { ...rule.review!, command: invalid } }]}).ok, false);
 }
 mkdirSync(join(f.root,"nested"));assert.equal(manager.replace("coderabbit",{...view,expectedRevision:view.revision,overrides:[{...view.overrides[0]!,repoRoot:join(f.root,"nested")}]}).ok,false);
 assert.ok(manager.replace("coderabbit",{...view,expectedRevision:view.revision,overrides:[]}).ok);
 view=manager.get("coderabbit")!;
 assert.equal(view.overrides.length,0);
 assert.deepEqual((await resolve(view)).command, defaultCommand);
 assert.ok(manager.replace("coderabbit", {...view, expectedRevision: view.revision, defaultCommand: null}).ok);
 assert.deepEqual((await resolve(manager.get("coderabbit")!)).command, ["coderabbit", "review", "--deep"]);
});
test("normalized findings use the existing quota and authenticated reader; raw clipping loses no semantic body",()=>{
 const service=new WorkflowCommandArtifactService(openDb(),join(home,"bodies"));const input={runId:"run",submissionId:"sub",attemptId:"attempt"};
 const capture=service.beginCapture({...input,semanticBytes:4*1024*1024});capture.push("stdout",Buffer.alloc(3*1024*1024,120));capture.finalize(true);
 const body=Buffer.from('{"id":"early finding","comment":"retained independently"}\n');const artifact=service.publishFindings(input,body,true);
 assert.equal(artifact.availability,"retained");assert.equal(artifact.droppedBytes,0);assert.equal(service.read({runId:"run",attemptId:"attempt",artifactId:artifact.id}).text,body.toString());
 assert.throws(()=>service.read({runId:"other",attemptId:"attempt",artifactId:artifact.id}),/No such/);
 const noReserve=service.publishFindings({runId:"run",submissionId:"sub",attemptId:"no-reservation"},body,true);assert.equal(noReserve.availability,"unavailable");
});
test("all 33 previously published versions retain exact hashes; only No-Mistakes appends the stage",()=>{
 const expected=JSON.parse(readFileSync(new URL("./fixtures/coderabbit-workflow-history.json",import.meta.url),"utf8"));
 for(const [id,hash] of Object.entries(expected)){const v=BUILTIN_WORKFLOWS.flatMap(w=>w.versions).find(v=>v.id===id)!;assert.equal(createHash("sha256").update(JSON.stringify(v)).digest("hex"),hash,id);}
 const noMistakes=BUILTIN_WORKFLOWS.find(w=>w.definition.id.includes("no-mistakes"))!;assert.equal(noMistakes.versions.length,24);
 const nodes=noMistakes.versions.at(-1)!.graph.nodes;assert.equal(nodes.filter(n=>n.kind==="check"&&n.slot==="coderabbit").length,1);
 for(const w of BUILTIN_WORKFLOWS.filter(w=>w!==noMistakes))assert.ok(!w.versions.some(v=>v.graph.nodes.some(n=>n.kind==="check"&&n.slot==="coderabbit")));
});
test("a known vendor wait blocks explicit retry without another probe or execution",async()=>{
 const i=input();i.coderabbit!.retryAt=Date.now()+120000;let releases=0;i.reserveRun=()=>({granted:true,spent:1,release:()=>{releases++;}});
 const r=await runCheck(i,{codeRabbitProbe:async()=>{throw new Error("must not probe during vendor wait");},execute:async()=>{throw new Error("must not execute");}});
 assert.equal(r.kind,"action_required");if(r.kind==="action_required")assert.match(r.reason,/vendor wait is active/);assert.equal(releases,1);
});
test("a runtime refusal proven before process start returns its allowance",async()=>{
 const i=input();let releases=0;i.reserveRun=()=>({granted:true,spent:0,release:()=>{releases++;}});
 const r=await runCheck(i,{...deps(),execute:async()=>({kind:"infrastructure",started:false,reason:"no lease could be acquired"})});
 assert.equal(r.kind,"action_required");assert.equal(releases,1);
});

test("CodeRabbit hands a withheld verdict to automatic infrastructure recovery", async () => {
 const i = input();
 let refunds = 0;
 i.reserveRun = () => ({ granted: true, spent: 0, release: () => { refunds++; } });
 const reason = "the coderabbit check exited 2, but git ls-remote --symref origin HEAD was stopped during worktree hand-back";
 const execution = {
  kind: "infrastructure" as const, cleanupFailed: true as const, reason,
  review: { ...summary, status: "incomplete" as const },
 };
 const result = await runCheck(i, { ...deps(), execute: async () => execution });
 assert.equal(result.kind, "infrastructure");
 assert.equal(result.reason, reason);
 assert.equal(refunds, 1);
});
test("unexpected comparison and executor failures log classified secret-free diagnostics",async(t)=>{
 const logs:string[]=[];t.mock.method(console,"error",(...args:unknown[])=>logs.push(args.join(" ")));
 for(const stage of ["comparison","execution"]){
  const i=input(),d=deps();const fail=async()=>{throw new SyntaxError("credential=fixture-secret corrupt metadata");};
  if(stage==="comparison")i.coderabbit!.comparison=fail;else d.execute=fail;
  const r=await runCheck(i,d);assert.equal(r.kind,"action_required");
  if(r.kind==="action_required")assert.doesNotMatch(r.reason,/fixture-secret/);
  assert.match(logs.at(-1)??"",new RegExp(`event=coderabbit_exception.*state=${stage}.*error=SyntaxError`));
 }
 assert.ok(logs.every(line=>line.length<=200&&!line.includes("fixture-secret")));
});

test("an executor exception cannot refund a review that may already have started",async()=>{
 const i=input();let releases=0;i.reserveRun=()=>({granted:true,spent:0,release:()=>{releases++;}});
 const r=await runCheck(i,{...deps(),execute:async()=>{throw new Error("metadata persistence failed after the child exited");}});
 assert.equal(r.kind,"action_required");assert.equal(releases,0);
});
test("pending semantic publication keeps its reserved quota across asynchronous lease settlement",()=>{
 const db=openDb(),service=new WorkflowCommandArtifactService(db,join(home,"semantic-quota"));
 const input={runId:"semantic-quota-run",submissionId:"semantic-quota-sub",attemptId:"semantic-pending"};
 const bytes=Buffer.alloc(2*1024*1024,120);
 const semantic=service.beginCapture({...input,semanticBytes:4*1024*1024});semantic.push("stdout",bytes);semantic.finalize(true);
 // Other nodes may run while lease settlement awaits. They must not steal this capacity.
 for(let n=0;n<29;n++){
  const c=service.beginCapture({...input,attemptId:`quota-fill-${n}`});c.push("stdout",bytes);c.finalize(true);
 }
 const refused=service.beginCapture({...input,attemptId:"quota-extra"});assert.equal(refused.capacity,0);refused.finalize(true);
 const findings=service.publishFindings(input,Buffer.alloc(4*1024*1024,120),true);assert.equal(findings.availability,"retained");
 const retained=db.prepare("SELECT SUM(retained_bytes) AS bytes FROM workflow_command_artifacts WHERE run_id = ?").get(input.runId) as {bytes:number};
 assert.equal(retained.bytes,64*1024*1024);
 const restarted=new WorkflowCommandArtifactService(db,join(home,"semantic-quota"));assert.equal(restarted.listForAttempt(input.attemptId).find(a=>a.kind==="findings")!.availability,"retained");
});

test("an incomplete review cannot skip the gate when a competing node consumes the allowance", async () => {
 const i=input();i.coderabbit!.incompleteReview=true;i.reserveRun=()=>({granted:false,spent:10});
 const d=deps();d.execute=async()=>{throw new Error("must not execute");};d.codeRabbitProbe=async()=>{throw new Error("must not probe");};
 const r=await runCheck(i,d);assert.equal(r.kind,"action_required");
 if(r.kind==="action_required"){
  assert.match(r.reason,/review remains incomplete.*allowance is exhausted/);
  assert.match(r.reason,/raise the run allowance in Library > Commands, then submit a new round/);
  assert.equal(r.setup,undefined);
 }
});

// A gate-incomplete review (unverified findings): verified findings decide the outcome, never the
// exit code, and unverified findings only ever add a warning.
const unverifiedReview = (counts: Partial<typeof summary.counts>, unverified: number) => ({
 ...summary, counts: { ...summary.counts, minor: 0, ...counts }, titles: [],
 unverified, unverifiedTitles: Array.from({ length: Math.min(unverified, 8) }, (_, i) => `unverified, may be wrong: Synthetic note ${i + 1} (src/b.ts:${i + 1})`),
 diagnostic: "Complete CodeRabbit review: synthetic",
});
async function unverifiedOutcome(review: ReturnType<typeof unverifiedReview>, exitCode: number) {
 const d = deps(); d.execute = async () => ({ kind: "exited", exitCode, output: "", truncatedBytes: 0, review });
 const r = await runCheck(input(), d);
 assert.equal(r.kind, "outcome");
 if (r.kind !== "outcome") throw new Error("expected an outcome");
 assert.ok(WorkflowCheckOutcomeSchema.safeParse(r.outcome).success, "the recorded outcome must stay schema-valid");
 return r.outcome;
}
test("a gate-incomplete review with verified blocking findings fails whatever its exit code was", async () => {
 for (const exitCode of [0, 1, 2]) {
  const outcome = await unverifiedOutcome(unverifiedReview({ major: 1 }, 2), exitCode);
  assert.equal(outcome.status, "failed", `exit ${exitCode}`);
  assert.equal(WorkflowCheckOutcomeSchema.parse(outcome).changesRequested, true);
  assert.doesNotMatch(outcome.note, /unverified|could not be verified/i, "the note reaches the session and reviewers");
  assert.match(outcome.warning ?? "", /2 findings could not be verified by CodeRabbit and were not counted toward the gate/);
 }
});
test("a gate-incomplete review with only advisory verified findings passes with a warning and spends one run", async () => {
 const outcome = await unverifiedOutcome(unverifiedReview({ minor: 1 }, 1), 1);
 assert.equal(outcome.status, "passed");
 assert.equal(outcome.changesRequested, undefined);
 assert.match(outcome.warning ?? "", /1 finding could not be verified by CodeRabbit and was not counted toward the gate/);
 assert.equal(outcome.review!.remainingRuns, 9);
 assert.equal(outcome.review!.unverified, 1);
});
test("a review that verified nothing passes with the stronger warning", async () => {
 const outcome = await unverifiedOutcome(unverifiedReview({}, 3), 1);
 assert.equal(outcome.status, "passed");
 assert.match(outcome.warning ?? "", /could not verify any of its 3 findings, so nothing in this review was verified/);
});
test("a clean review carries no warning", async () => {
 const d = deps(); d.execute = async () => ({ kind: "exited", exitCode: 0, output: "", truncatedBytes: 0, review: cleanReview });
 const r = await runCheck(input(), d);
 assert.equal(r.kind, "outcome");
 if (r.kind === "outcome") { assert.equal(r.outcome.status, "passed"); assert.equal(r.outcome.warning, undefined); }
});
test("only a review with nothing verified or unverified is clean enough to reuse", async () => {
 const { codeRabbitReviewIsClean } = await import("../src/shared/workflow.ts");
 assert.equal(codeRabbitReviewIsClean(cleanReview), true);
 assert.equal(codeRabbitReviewIsClean({ ...cleanReview, unverified: 0 }), true);
 assert.equal(codeRabbitReviewIsClean({ ...cleanReview, unverified: 2 }), false, "a warning is not a clean pass");
 assert.equal(codeRabbitReviewIsClean(summary), false);
 assert.equal(codeRabbitReviewIsClean({ ...cleanReview, status: "incomplete" }), false);
});
test("an incomplete review names its real cause and still blocks without a Setup link", async () => {
 const d = deps();
 d.execute = async () => ({ kind: "exited", exitCode: 1, output: "", truncatedBytes: 0, review: { ...summary, status: "incomplete", diagnostic: "CodeRabbit reported 3 unverified findings but sent 2" } });
 const r = await runCheck(input(), d);
 assert.equal(r.kind, "action_required");
 if (r.kind === "action_required") {
  assert.match(r.reason, /CodeRabbit reported 3 unverified findings but sent 2\. Inspect this attempt's retained CodeRabbit output\./);
  assert.equal(r.setup, undefined);
 }
});
test("exit 2 without blocking findings or unverified findings is inconsistent and requires recovery", async () => {
 const withUnverified = await unverifiedOutcome(unverifiedReview({ minor: 1 }, 1), 2);
 assert.equal(withUnverified.status, "passed", "only verified findings may decide a gate-incomplete review");
 const d = deps(); d.execute = async () => ({ kind: "exited", exitCode: 2, output: "", truncatedBytes: 0, review: cleanReview });
 const r = await runCheck(input(), d);
 assert.equal(r.kind, "action_required");
 if (r.kind === "action_required") {
  assert.equal(r.review?.status, "incomplete");
  assert.match(r.reason, /exit code 2.*no verified blocking findings/);
 }
});

test("the output tail a session reads is the CLI's structured records only", async () => {
 const { codeRabbitSessionOutput } = await import("../src/server/workflows/coderabbit.ts");
 const finding = JSON.stringify({ type: "finding", severity: "major", fileName: "a.ts", title: "Synthetic title", comment: "Synthetic verified", codegenInstructions: "Synthetic instructions", startLine: 1, endLine: 2 });
 // The same finding as the CLI prints it, with vendor prose in a property nobody approved, a nested object and its suggestions.
 const noisyFinding = JSON.stringify({ type: "finding", severity: "major", fileName: "a.ts", title: "Synthetic title", comment: "Synthetic verified", codegenInstructions: "Synthetic instructions",
   startLine: 1, endLine: 2, suggestions: ["Synthetic suggestion prose"], extra: "Synthetic extra prose", nested: { deep: { note: "Synthetic nested prose" } } });
 const unverified = JSON.stringify({ type: "unverified_finding", verificationUnavailable: true, fileName: "b.ts", startLine: 1, endLine: 1, comment: "Synthetic unverified" });
 const complete = JSON.stringify({ type: "complete", status: "review_completed", message: "Synthetic vendor prose", unverifiedFindings: 2, reviewedFiles: ["Synthetic/path.ts"], summary: { prose: "Synthetic summary prose" }, gate: { threshold: "major", status: "incomplete", blockingFindings: 1, hint: "Synthetic gate prose" } });
 const unknownEvents = [JSON.stringify({ type: "review_context", expectedDuration: "Synthetic duration prose" }), JSON.stringify({ type: "status", phase: "x", message: "Synthetic status prose" }),
   JSON.stringify({ type: "future_event", body: { text: "Synthetic future prose" } }), JSON.stringify([{ type: "finding", comment: "Synthetic array prose" }]), JSON.stringify("Synthetic bare string")];
 const output = ["CodeRabbit diagnostic: Synthetic stderr chatter", noisyFinding, unverified, "not json mentioning unverified_finding", ...unknownEvents, unverified, complete].join("\n");
 const stripped = JSON.stringify({ type: "complete", status: "review_completed", gate: { threshold: "major", status: "incomplete", blockingFindings: 1 } });
 assert.equal(codeRabbitSessionOutput(output), [finding, stripped].join("\n"));
 assert.equal(codeRabbitSessionOutput(finding), finding, "a finding and its own comment are what a repair needs");
 assert.doesNotMatch(codeRabbitSessionOutput(output), /prose|chatter|unverified|suggestion|extra|nested|reviewedFiles/i);
 const d = deps(); d.execute = async () => ({ kind: "exited", exitCode: 1, output, truncatedBytes: 0, review: unverifiedReview({ major: 1 }, 2) });
 const r = await runCheck(input(), d);
 assert.equal(r.kind, "outcome");
 if (r.kind === "outcome") {
  assert.doesNotMatch(r.outcome.output, /Synthetic unverified|Synthetic vendor prose|Synthetic stderr chatter|unverifiedFindings/);
  assert.match(r.outcome.output, /Synthetic verified/);
 }
});

test("a session reads the verified findings only; the operator reads everything", () => {
 const db = openDb();
 const service = new WorkflowCommandArtifactService(db, join(home, "bodies-audience"));
 const input = { runId: "run-aud", submissionId: "sub-aud", attemptId: "attempt-aud" };
 // The attempt's recorded outcome says its review carried unverified findings.
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES (?, ?, 'cr', 1, 'completed', 'fp', 1, 1, ?, 'coderabbit')`).run(input.attemptId, input.submissionId, JSON.stringify({ review: { unverified: 2 } }));
 const capture = service.beginCapture({ ...input, semanticBytes: 4 * 1024 * 1024 });
 capture.push("stdout", Buffer.from('{"type":"finding"}\n{"type":"unverified_finding","comment":"Synthetic unverified"}\n'));
 const artifacts = capture.finalize(true);
 const verified = '{"type":"finding","comment":"Synthetic verified"}\n';
 const unverifiedRows = '{"type":"unverified_finding","comment":"Synthetic unverified one"}\n{"type":"unverified_finding","comment":"Synthetic unverified two"}\n';
 const findings = service.publishFindings(input, Buffer.from(verified + unverifiedRows), true);
 const stdout = artifacts.find(a => a.kind === "stdout")!;
 const read = (artifactId: string, audience: "operator" | "session", extra: { cursor?: string | null; limit?: number } = {}) =>
  service.read({ runId: input.runId, attemptId: input.attemptId, artifactId, ...extra }, audience);

 // Operator: everything, as before.
 assert.match(read(findings.id, "operator").text, /Synthetic unverified two/);
 assert.match(read(stdout.id, "operator").text, /Synthetic unverified/);
 // Session: the findings stream ends where the unverified rows begin, however it is paged.
 const whole = read(findings.id, "session");
 assert.equal(whole.text, verified);
 assert.equal(whole.nextCursor, null);
 assert.equal(whole.artifact.retainedBytes, Buffer.byteLength(verified));
 let text = ""; let cursor: string | null = null;
 do { const page = read(findings.id, "session", { cursor, limit: 16 }); text += page.text; cursor = page.nextCursor; } while (cursor);
 assert.equal(text, verified);
 assert.doesNotMatch(JSON.stringify(whole), /unverified/i);
 // Session: the raw stream interleaves them, so it is not served, and the refusal does not say why.
 assert.throws(() => read(stdout.id, "session"), (error: Error) => /available to the operator only/.test(error.message) && !/unverified|verify/i.test(error.message));
 // The guard does not depend on the parsed count: a record the parser REJECTED (a bad line range) is
 // in the raw stream and in no count, and the attempt that rejected it is the one to keep from a session.
 db.prepare("UPDATE workflow_node_attempts SET output_json = ? WHERE id = ?").run(JSON.stringify({ review: { status: "incomplete", diagnostic: "Invalid CodeRabbit line range" } }), input.attemptId);
 assert.throws(() => read(stdout.id, "session"), /available to the operator only/);
 assert.match(read(stdout.id, "operator").text, /Synthetic unverified/);
 assert.equal(read(findings.id, "session").text, verified);
 // The guard reads JSON the way the parser does, and fails closed on anything it cannot establish as safe: a
 // record whose type is JSON-escaped decodes to an unverified finding but defeats a byte search, and a line
 // that is not a record at all cannot be shown to be harmless.
 const streams: Array<[string, string]> = [
  ["a JSON-escaped record type", '{"type":"finding","comment":"Synthetic ok"}\n{"type":"unverified_f\\u0069nding","comment":"Synthetic hidden"}\n'],
  ["a line that is not a record", '{"type":"finding","comment":"Synthetic ok"}\nnot json at all\n'],
  ["a bare JSON value", '{"type":"finding","comment":"Synthetic ok"}\n"just a string"\n'],
  ["a truncated record", '{"type":"finding","comment":"Synthetic ok"}\n{"type":"unverified_f'],
  ["a completion that counts unverified findings but sent no records", '{"type":"finding","comment":"Synthetic ok"}\n{"type":"complete","status":"review_completed","unverifiedFindings":3,"gate":{"threshold":"major","status":"incomplete","blockingFindings":0}}\n'],
 ];
 streams.forEach(([name, body], index) => {
  const id = { runId: "run-aud", submissionId: "sub-aud", attemptId: "attempt-aud-fc-" + index };
  db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
    VALUES (?, ?, 'cr', 3, 'completed', 'fp', 1, 1, ?, 'coderabbit')`).run(id.attemptId, id.submissionId, JSON.stringify({ review: { status: "incomplete" } }));
  const capture = service.beginCapture({ ...id, semanticBytes: 4 * 1024 * 1024 });
  capture.push("stdout", Buffer.from(body));
  const artifact = capture.finalize(true).find(a => a.kind === "stdout")!;
  assert.throws(() => service.read({ runId: id.runId, attemptId: id.attemptId, artifactId: artifact.id }, "session"), /available to the operator only/, name);
  assert.match(service.read({ runId: id.runId, attemptId: id.attemptId, artifactId: artifact.id }, "operator").text, /Synthetic ok/, name + " stays readable by the operator");
 });
 // An attempt whose stream holds no unverified record at all is read in full by a session.
 const cleanInput = { runId: "run-aud", submissionId: "sub-aud", attemptId: "attempt-aud-clean" };
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES (?, ?, 'cr', 2, 'completed', 'fp', 1, 1, ?, 'coderabbit')`).run(cleanInput.attemptId, cleanInput.submissionId, JSON.stringify({ review: { unverified: 0 } }));
 const cleanCapture = service.beginCapture({ ...cleanInput, semanticBytes: 4 * 1024 * 1024 });
 cleanCapture.push("stdout", Buffer.from('{"type":"finding","comment":"Synthetic clean"}\n'));
 const cleanStdout = cleanCapture.finalize(true).find(a => a.kind === "stdout")!;
 assert.match(service.read({ runId: cleanInput.runId, attemptId: cleanInput.attemptId, artifactId: cleanStdout.id }, "session").text, /Synthetic clean/);
});

test("a session reads a clean CodeRabbit stdout only through the approved-field projection; the operator reads the raw stream", () => {
 const db = openDb();
 const service = new WorkflowCommandArtifactService(db, join(home, "bodies-projection"));
 const input = { runId: "run-proj", submissionId: "sub-proj", attemptId: "attempt-proj" };
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES (?, ?, 'cr', 1, 'completed', 'fp', 1, 1, ?, 'coderabbit')`).run(input.attemptId, input.submissionId, JSON.stringify({ review: { unverified: 0 } }));
 // Every line is a JSON record and none is unverified, so the stream passes the guard - and is still raw vendor output.
 const lines = [
  JSON.stringify({ type: "review_context", expectedDuration: "Synthetic duration prose" }),
  JSON.stringify({ type: "future_event", account: { email: "Synthetic account data" } }),
  JSON.stringify({ type: "finding", severity: "major", fileName: "a.ts", title: "Synthetic title", comment: "Synthetic verified comment", startLine: 1, endLine: 2,
   extraVendorField: "Synthetic extra prose", suggestions: ["Synthetic suggestion prose"], nested: { note: "Synthetic nested prose" } }),
  JSON.stringify({ type: "complete", status: "review_completed", outcome: "completed", findings: 1, message: "Synthetic vendor message", reviewedFiles: ["Synthetic/path.ts"],
   gate: { threshold: "major", status: "blocked", blockingFindings: 1, hint: "Synthetic gate prose" } }),
 ];
 const capture = service.beginCapture({ ...input, semanticBytes: 4 * 1024 * 1024 });
 capture.push("stdout", Buffer.from(lines.join("\n") + "\n"));
 const stdout = capture.finalize(true).find(a => a.kind === "stdout")!;
 const read = (audience: "operator" | "session", extra: { cursor?: string | null; limit?: number } = {}) =>
  service.read({ runId: input.runId, attemptId: input.attemptId, artifactId: stdout.id, ...extra }, audience);

 // The operator's retained copy is the whole raw stream. That is the long-standing diagnostic viewer and the operator
 // chose to keep it: the rule against surfacing stderr, account data and vendor prose binds what a session or a
 // Persona reads, which is what the rest of this test asserts.
 const operator = read("operator").text;
 for (const prose of ["Synthetic vendor message", "Synthetic extra prose", "Synthetic account data", "Synthetic gate prose"]) assert.match(operator, new RegExp(prose));
 // A session reads only the approved fields: the verified comment stays, every piece of vendor prose goes.
 const session = read("session");
 assert.match(session.text, /Synthetic verified comment/);
 assert.match(session.text, /Synthetic title/);
 assert.doesNotMatch(session.text, /prose|Synthetic vendor message|Synthetic account data|Synthetic\/path|extraVendorField|future_event|review_context|nested|suggestion/i);
 assert.equal(session.nextCursor, null);
 assert.equal(session.artifact.retainedBytes, Buffer.byteLength(session.text), "the descriptor reports the projected size");
 // Paged, the projection joins up to the same text, and the cursor cannot run past it.
 let paged = ""; let cursor: string | null = null;
 do { const page = read("session", { cursor, limit: 24 }); paged += page.text; cursor = page.nextCursor; } while (cursor);
 assert.equal(paged, session.text);
});

test("a session's cut of the findings stream parses rows, fails closed, and leaves other findings whole", async () => {
 const { codeRabbitVerifiedFindingsEnd } = await import("../src/server/workflows/coderabbit-session-output.ts");
 const verified = JSON.stringify({ type: "finding", comment: "Synthetic verified" }) + "\n";
 const bytes = (text: string) => Buffer.from(text);
 // However an unverified row is spelled or ordered, the readable part ends before it.
 const spellings: Array<[string, string]> = [
  ["a different key order", JSON.stringify({ id: "x", comment: "Synthetic hidden", type: "unverified_finding", verified: false }) + "\n"],
  ["pretty-printed", JSON.stringify({ type: "unverified_finding", comment: "Synthetic hidden" }, null, 2).replace(/\n/g, " ") + "\n"],
  ["a JSON-escaped type", '{"type":"unverified_f\\u0069nding","comment":"Synthetic hidden"}\n'],
  ["a row of an unknown shape", JSON.stringify({ type: "future_row", comment: "Synthetic hidden" }) + "\n"],
  ["a line that is not JSON", "Synthetic hidden prose\n"],
  ["a bare JSON value", '"Synthetic hidden"\n'],
 ];
 for (const [name, row] of spellings) {
  assert.equal(codeRabbitVerifiedFindingsEnd(bytes(verified + row)), Buffer.byteLength(verified), name);
  // Order is not trusted: a verified row AFTER a hidden one is not shown either.
  assert.equal(codeRabbitVerifiedFindingsEnd(bytes(row + verified)), 0, name + " first");
 }
 assert.equal(codeRabbitVerifiedFindingsEnd(bytes(verified + verified)), Buffer.byteLength(verified) * 2, "verified rows only are returned whole");
 assert.equal(codeRabbitVerifiedFindingsEnd(bytes("")), 0);

 // Through the service: a CodeRabbit attempt is cut, Local Inspector's findings body (a JSON array) is not.
 const db = openDb();
 const service = new WorkflowCommandArtifactService(db, join(home, "bodies-cut"));
 const attempt = (id: string, slot: string) => db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES (?, 'sub-cut', 'n', 1, 'completed', 'fp', 1, 1, '{}', ?)`).run(id, slot);
 const publish = (attemptId: string, body: string) => {
  const ids = { runId: "run-cut", submissionId: "sub-cut", attemptId };
  service.beginCapture({ ...ids, semanticBytes: 4 * 1024 * 1024 }).finalize(true);
  return service.publishFindings(ids, Buffer.from(body), true);
 };
 attempt("attempt-cut-cr", "coderabbit");
 const crBody = verified + JSON.stringify({ id: "r", comment: "Synthetic hidden", type: "unverified_finding" }) + "\n";
 const cr = publish("attempt-cut-cr", crBody);
 const crSession = service.read({ runId: "run-cut", attemptId: "attempt-cut-cr", artifactId: cr.id }, "session").text;
 assert.equal(crSession, verified);
 assert.match(service.read({ runId: "run-cut", attemptId: "attempt-cut-cr", artifactId: cr.id }, "operator").text, /Synthetic hidden/);
 attempt("attempt-cut-insp", "inspector");
 const inspectorBody = JSON.stringify([{ id: "f1", comment: "Synthetic inspector finding" }], null, 2);
 const insp = publish("attempt-cut-insp", inspectorBody);
 assert.equal(service.read({ runId: "run-cut", attemptId: "attempt-cut-insp", artifactId: insp.id }, "session").text, inspectorBody, "another slot's findings are read whole");
});

test("CodeRabbit's stderr is operator-only for a session; another slot's stderr is not", () => {
 const db = openDb();
 const service = new WorkflowCommandArtifactService(db, join(home, "bodies-stderr"));
 const prepare = (id: string, slot: string) => {
  db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
    VALUES (?, 'sub-err', 'n', 1, 'completed', 'fp', 1, 1, '{}', ?)`).run(id, slot);
  const ids = { runId: "run-err", submissionId: "sub-err", attemptId: id };
  const capture = service.beginCapture(ids);
  capture.push("stderr", Buffer.from("Synthetic stderr prose\n"));
  return { ids, stderr: capture.finalize(true).find(a => a.kind === "stderr")! };
 };
 const cr = prepare("attempt-err-cr", "coderabbit");
 assert.throws(() => service.read({ runId: "run-err", attemptId: "attempt-err-cr", artifactId: cr.stderr.id }, "session"), /available to the operator only/);
 assert.match(service.read({ runId: "run-err", attemptId: "attempt-err-cr", artifactId: cr.stderr.id }, "operator").text, /Synthetic stderr prose/);
 const other = prepare("attempt-err-test", "test");
 assert.match(service.read({ runId: "run-err", attemptId: "attempt-err-test", artifactId: other.stderr.id }, "session").text, /Synthetic stderr prose/);
});

test("a session read never follows a link: the stream is opened once, without following, and that is what is checked and served", async () => {
 const { symlinkSync } = await import("node:fs");
 const db = openDb();
 const root = join(home, "bodies-symlink");
 const service = new WorkflowCommandArtifactService(db, root);
 const target = join(home, "symlink-target.ndjson");
 // A structured, harmless-looking record in a file that belongs to no attempt.
 writeFileSync(target, JSON.stringify({ type: "finding", severity: "major", comment: "Synthetic foreign record" }) + "\n");
 const prepare = (id: string, kind: "stdout" | "findings") => {
  db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
    VALUES (?, 'sub-link', 'n', 1, 'completed', 'fp', 1, 1, '{}', 'coderabbit')`).run(id);
  const ids = { runId: "run-link", submissionId: "sub-link", attemptId: id };
  const capture = service.beginCapture({ ...ids, semanticBytes: 4 * 1024 * 1024 });
  capture.push("stdout", Buffer.from(JSON.stringify({ type: "finding", comment: "Synthetic own record" }) + "\n"));
  const artifacts = capture.finalize(true);
  const artifact = kind === "findings" ? service.publishFindings(ids, Buffer.from(JSON.stringify({ type: "finding", comment: "Synthetic own record" }) + "\n"), true)
    : artifacts.find(a => a.kind === "stdout")!;
  return { ids, artifact };
 };
 const swapForLink = (artifactId: string) => {
  const key = (db.prepare("SELECT storage_key FROM workflow_command_artifacts WHERE id = ?").get(artifactId) as { storage_key: string }).storage_key;
  const path = join(root, "retained", key);
  rmSync(path, { force: true });
  symlinkSync(target, path);
 };
 for (const kind of ["stdout", "findings"] as const) {
  const { ids, artifact } = prepare("attempt-link-" + kind, kind);
  const read = (audience: "operator" | "session") => service.read({ runId: ids.runId, attemptId: ids.attemptId, artifactId: artifact.id }, audience);
  assert.match(read("session").text, /Synthetic own record/, kind + " reads before the swap");
  swapForLink(artifact.id);
  for (const audience of ["session", "operator"] as const) {
   assert.throws(() => read(audience), (error: Error) => /could not be opened safely/.test(error.message) && !/Synthetic foreign record/.test(error.message), kind + " " + audience);
  }
 }
});

test("a session's findings pages are served from the bytes that were checked, not from a second read of the file", async () => {
 const { openSync, writeSync, closeSync, constants } = await import("node:fs");
 const db = openDb();
 const root = join(home, "bodies-checked");
 const verified = JSON.stringify({ type: "finding", comment: "Synthetic verified one" }) + "\n";
 const second = JSON.stringify({ type: "finding", comment: "Synthetic verified two" }) + "\n";
 const hidden = JSON.stringify({ type: "unverified_finding", comment: "Synthetic hidden comment" }) + "\n";
 // The same length as the verified range, so a write cannot be told apart by the byte count.
 const tamper = "X".repeat(Buffer.byteLength(verified) - 1) + "\n";
 // A service that rewrites the retained file in place at the one point between the check and the first page.
 let tamperPath = "";
 class Hostile extends WorkflowCommandArtifactService {
  protected override afterSessionBodyChecked(): void {
   if (!tamperPath) return;
   const fd = openSync(tamperPath, constants.O_WRONLY);
   writeSync(fd, tamper, 0);
   closeSync(fd);
  }
 }
 const service = new Hostile(db, root);
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES ('attempt-checked', 'sub-checked', 'n', 1, 'completed', 'fp', 1, 1, '{}', 'coderabbit')`).run();
 const ids = { runId: "run-checked", submissionId: "sub-checked", attemptId: "attempt-checked" };
 service.beginCapture({ ...ids, semanticBytes: 4 * 1024 * 1024 }).finalize(true);
 const findings = service.publishFindings(ids, Buffer.from(verified + second + hidden), true);
 const key = (db.prepare("SELECT storage_key FROM workflow_command_artifacts WHERE id = ?").get(findings.id) as { storage_key: string }).storage_key;
 const read = (cursor: string | null = null) => service.read({ ...ids, artifactId: findings.id, cursor }, "session");

 // Before any tampering the session sees the two verified rows and not the hidden one.
 assert.equal(read().text, verified + second);
 // With the file rewritten in place between the check and the page, the page is still the CHECKED bytes.
 tamperPath = join(root, "retained", key);
 const served = read();
 assert.equal(served.text, verified + second, "the tampered bytes are never served");
 assert.doesNotMatch(served.text, /XXXX/);
 // The operator's read is a plain read of the retained file and is not the subject of the invariant.
 assert.match(service.read({ ...ids, artifactId: findings.id }, "operator").text, /XXXX/);
});

test("a session is refused CodeRabbit stderr before the retained file is touched", () => {
 const db = openDb();
 const root = join(home, "bodies-stderr-absent");
 const service = new WorkflowCommandArtifactService(db, root);
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES ('attempt-stderr-gone', 'sub-gone', 'n', 1, 'completed', 'fp', 1, 1, '{}', 'coderabbit')`).run();
 const ids = { runId: "run-gone", submissionId: "sub-gone", attemptId: "attempt-stderr-gone" };
 const capture = service.beginCapture(ids);
 capture.push("stderr", Buffer.from("Synthetic stderr prose\n"));
 const stderr = capture.finalize(true).find(a => a.kind === "stderr")!;
 const key = (db.prepare("SELECT storage_key FROM workflow_command_artifacts WHERE id = ?").get(stderr.id) as { storage_key: string }).storage_key;
 const path = join(root, "retained", key);
 const read = (audience: "operator" | "session") => service.read({ ...ids, artifactId: stderr.id }, audience);
 // With the body present or gone, or replaced by a directory the open would not be a plain file, a session
 // is told the same thing, from the row alone.
 for (const state of ["present", "absent", "directory"] as const) {
  if (state === "absent") rmSync(path, { force: true });
  if (state === "directory") mkdirSync(path);
  assert.throws(() => read("session"), (error: Error & { code?: string }) => error.code === "command_output_operator_only" && /available to the operator only/.test(error.message), state);
 }
 // The operator's raw viewer is unchanged: with the body gone it reports the missing file, not the refusal.
 assert.throws(() => read("operator"), (error: Error & { code?: string }) => error.code !== "command_output_operator_only");
});

test("a later page of a session's CodeRabbit findings is the next verified bytes and never an unverified row", () => {
 const db = openDb();
 const service = new WorkflowCommandArtifactService(db, join(home, "bodies-pages"));
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES ('attempt-pages', 'sub-pages', 'n', 1, 'completed', 'fp', 1, 1, '{}', 'coderabbit')`).run();
 const ids = { runId: "run-pages", submissionId: "sub-pages", attemptId: "attempt-pages" };
 service.beginCapture({ ...ids, semanticBytes: 4 * 1024 * 1024 }).finalize(true);
 const row = (kind: string, n: number) => JSON.stringify({ type: kind, comment: "Synthetic " + kind + " row number " + n }) + "\n";
 const verified = [1, 2, 3, 4].map(n => row("finding", n)).join("");
 const hidden = row("unverified_finding", 1) + row("unverified_finding", 2);
 const findings = service.publishFindings(ids, Buffer.from(verified + hidden), true);
 const limit = 70;
 assert.ok(Buffer.byteLength(verified) > limit * 2, "the verified rows span more than two pages");
 const pages: string[] = [];
 let cursor: string | null = null;
 do {
  const page: WorkflowCommandOutputPage = service.read({ ...ids, artifactId: findings.id, cursor, limit }, "session");
  pages.push(page.text);
  cursor = page.nextCursor;
 } while (cursor && pages.length < 50);
 assert.ok(pages.length >= 3, "several pages were read");
 // Each page is the exact next slice of the verified bytes; together they are all of them and nothing more.
 const whole = Buffer.from(verified);
 pages.forEach((text, i) => assert.equal(text, whole.subarray(i * limit, (i + 1) * limit).toString("utf8"), "page " + (i + 1)));
 assert.equal(pages.join(""), verified);
 assert.doesNotMatch(pages.join(""), /unverified/);
 // The operator's read of the same artifact still reaches the hidden rows.
 assert.match(service.read({ ...ids, artifactId: findings.id }, "operator").text, /unverified_finding/);
});

test("a session is refused stdout the attempt already records as carrying unverified findings before the retained file is touched", () => {
 const db = openDb();
 const root = join(home, "bodies-stdout-absent");
 const service = new WorkflowCommandArtifactService(db, root);
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES ('attempt-stdout-gone', 'sub-sgone', 'n', 1, 'completed', 'fp', 1, 1, ?, 'coderabbit')`).run(JSON.stringify({ review: { status: "passed", unverified: 2 } }));
 const ids = { runId: "run-sgone", submissionId: "sub-sgone", attemptId: "attempt-stdout-gone" };
 const capture = service.beginCapture(ids);
 capture.push("stdout", Buffer.from(JSON.stringify({ type: "finding", comment: "Synthetic verified one" }) + "\n"));
 const stdout = capture.finalize(true).find(a => a.kind === "stdout")!;
 const key = (db.prepare("SELECT storage_key FROM workflow_command_artifacts WHERE id = ?").get(stdout.id) as { storage_key: string }).storage_key;
 const path = join(root, "retained", key);
 const read = (audience: "operator" | "session") => service.read({ ...ids, artifactId: stdout.id }, audience);
 const refused = (error: Error & { code?: string }) => error.code === "command_output_operator_only" && /available to the operator only/.test(error.message);
 for (const state of ["present", "absent", "directory"] as const) {
  if (state === "absent") rmSync(path, { force: true });
  if (state === "directory") mkdirSync(path);
  assert.throws(() => read("session"), refused, state);
 }
 // The operator's raw viewer is unchanged: with the body gone it reports the missing file, not the refusal.
 assert.throws(() => read("operator"), (error: Error & { code?: string }) => error.code !== "command_output_operator_only");
});

test("a session's stdout projection is built from the bytes that were checked, not from a second read of the file", async () => {
 const { openSync, writeSync, closeSync, constants } = await import("node:fs");
 const db = openDb();
 const root = join(home, "bodies-stdout-checked");
 const checkedRow = JSON.stringify({ type: "finding", severity: "major", comment: "Synthetic checked comment" }) + "\n";
 // The same length as the checked row, so a rewrite cannot be told apart by the byte count, and a verified
 // record the guard would also accept: only a second read could make it appear.
 const tamper = JSON.stringify({ type: "finding", severity: "major", comment: "Synthetic TAMPERED comment" }).padEnd(Buffer.byteLength(checkedRow) - 1, " ") + "\n";
 let tamperPath = "";
 class Hostile extends WorkflowCommandArtifactService {
  protected override afterSessionBodyChecked(): void {
   if (!tamperPath) return;
   const fd = openSync(tamperPath, constants.O_WRONLY);
   writeSync(fd, tamper, 0);
   closeSync(fd);
  }
 }
 const service = new Hostile(db, root);
 db.prepare(`INSERT OR REPLACE INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at, output_json, check_run_slot)
   VALUES ('attempt-stdout-checked', 'sub-schecked', 'n', 1, 'completed', 'fp', 1, 1, '{}', 'coderabbit')`).run();
 const ids = { runId: "run-schecked", submissionId: "sub-schecked", attemptId: "attempt-stdout-checked" };
 const capture = service.beginCapture(ids);
 capture.push("stdout", Buffer.from(checkedRow));
 const stdout = capture.finalize(true).find(a => a.kind === "stdout")!;
 const key = (db.prepare("SELECT storage_key FROM workflow_command_artifacts WHERE id = ?").get(stdout.id) as { storage_key: string }).storage_key;
 const read = (audience: "operator" | "session") => service.read({ ...ids, artifactId: stdout.id }, audience);

 assert.match(read("session").text, /Synthetic checked comment/);
 tamperPath = join(root, "retained", key);
 const served = read("session");
 assert.match(served.text, /Synthetic checked comment/, "the checked bytes are what is projected");
 assert.doesNotMatch(served.text, /TAMPERED/, "bytes written after the check are never served");
 // The operator's read is a plain read of the retained file and is not the subject of the invariant.
 assert.match(read("operator").text, /TAMPERED/);
});
