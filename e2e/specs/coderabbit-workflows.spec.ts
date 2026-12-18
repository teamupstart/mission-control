import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Page } from "@playwright/test";
import { WORKFLOW_EXECUTION_LIMITS, type WorkflowCommandView, type WorkflowRunDetail } from "../../src/shared/workflow.ts";

async function api<T>(d:DaemonHandle,path:string,body?:unknown,method?:string):Promise<T>{
 const r=await fetch(`${d.baseURL}${path}`,{method:method??(body===undefined?"GET":"POST"),headers:{"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
 if(!r.ok)throw new Error(`${path}: ${r.status} ${await r.text()}`);return await r.json() as T;
}

// Keep pull-request-writing off so CodeRabbit workflow runs do not block on PR-draft preflight.
test.beforeEach(async ({ daemon }) => {
 await api(daemon, "/api/feature-flags", { kind: "flag", id: "pull-request-writing", enabled: false }, "PUT");
});
function git(d:DaemonHandle,...args:string[]){return execFileSync("git",["-C",d.repo,...args],{encoding:"utf8"}).trim();}
function yaml(d:DaemonHandle,source:string|null){
 if(source!==null)writeFileSync(join(d.repo,".coderabbit.yaml"),source);
 git(d,"add",".");git(d,"-c","user.name=Fixture","-c","user.email=fixture@example.com","-c","commit.gpgsign=false","commit","--allow-empty","-qm","CodeRabbit fixture");
}
async function dispatch(page:Page,d:DaemonHandle){
 await page.getByRole("button",{name:"Dispatch"}).click();const dialog=page.getByRole("dialog",{name:"Dispatch an agent"});
 await dialog.getByPlaceholder("search repos or type a path…").fill(d.repo);await page.keyboard.press("Escape");
 await dialog.getByPlaceholder("What should this agent do?").fill("Hold the CodeRabbit workflow fixture");
 await dialog.locator("select").filter({hasText:"finish without a Workflow"}).selectOption("__none");
 await dialog.getByRole("button",{name:"Dispatch now"}).click();await expect(dialog).toBeHidden();
 let id="";await expect.poll(async()=>{const ss=await api<Array<{id:string;state:string}>>(d,"/api/sessions");const s=ss.find(s=>s.state!=="exited");id=s?.id??"";return s?.state;}).toBe("idle");return id;
}
async function start(page:Page,d:DaemonHandle, options:{group?:boolean;maxRuns?:number;checks?:boolean; builtIn?:boolean;version?:number;missingBase?:boolean}={}){
 const base=git(d,"rev-parse","HEAD~1");git(d,"update-ref","refs/remotes/origin/main",base);git(d,"symbolic-ref","refs/remotes/origin/HEAD","refs/remotes/origin/main");
 const sessionId=await dispatch(page,d);
 // Dispatch can lease a pre-existing branch. The submission must inspect that checkout,
 // so author the fixture configuration there, just as the owning session would.
 const session=(await api<Array<{id:string;cwd:string}>>(d,"/api/sessions")).find(s=>s.id===sessionId)!;
 let source:string|null=null;try{source=readFileSync(join(d.repo,".coderabbit.yaml"),"utf8");}catch{/* absent */}
 if(source!==null){
  writeFileSync(join(session.cwd,".coderabbit.yaml"),source);
  execFileSync("git",["-C",session.cwd,"add",".coderabbit.yaml"]);
  execFileSync("git",["-C",session.cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.com","-c","commit.gpgsign=false","commit","--allow-empty","-qm","Captured CodeRabbit fixture"]);
 }
 // Dispatch can refresh the observed default while preparing its worktree.
 if(options.missingBase)git(d,"symbolic-ref","--delete","refs/remotes/origin/HEAD");

 await api(d,"/api/workflows/config",{liveEnabled:true,checksEnabled:options.checks??true,repoAllowlist:[d.repo],defaultWorkflowId:null,checkCommands:[]},"PUT");
 if(options.maxRuns){const command=await api<Record<string,unknown>>(d,"/api/workflow-commands/coderabbit");await api(d,"/api/workflow-commands/coderabbit",{...command,expectedRevision:command.revision,maxRuns:options.maxRuns},"PUT");}
 const nodes=[{id:"s",kind:"session",position:{x:0,y:0}},{id:"cr",kind:"check",slot:"coderabbit",position:{x:200,y:0}},{id:"e",kind:"end",outcome:"Approved",position:{x:600,y:0}}];
 const edges=[{id:"a",source:"s",sourcePort:"submitted",target:"cr",targetPort:"activate"},{id:"p",source:"cr",sourcePort:"pass",target:"e",targetPort:"terminal"},{id:"f",source:"cr",sourcePort:"fail",target:"s",targetPort:"return_for_changes"}];
 if(options.group){nodes.push({id:"cr2",kind:"check",slot:"coderabbit",position:{x:200,y:200}},{id:"join",kind:"all_pass",position:{x:400,y:100}} as never);
  edges[1].target="join";edges[1].targetPort="result";edges[2].target="join";edges[2].targetPort="result";
  edges.push({id:"a2",source:"s",sourcePort:"submitted",target:"cr2",targetPort:"activate"},{id:"p2",source:"cr2",sourcePort:"pass",target:"join",targetPort:"result"},{id:"f2",source:"cr2",sourcePort:"fail",target:"join",targetPort:"result"},{id:"jp",source:"join",sourcePort:"pass",target:"e",targetPort:"terminal"},{id:"jf",source:"join",sourcePort:"fail",target:"s",targetPort:"return_for_changes"});
 }
 let versionId:string;
 if(options.builtIn){const versions=await api<Array<{id:string}>>(d,"/api/workflows/builtin-workflow:no-mistakes-review/versions");versionId=options.version ? versions.find(v=>v.id.endsWith(`@${options.version}`))!.id : versions[0]!.id;}
 else {const w=await api<{workflow:{id:string}}>(d,"/api/workflows",{name:"Arbitrary CodeRabbit workflow",draft:{nodes,edges}});const p=await api<{version:{id:string}}>(d,`/api/workflows/${w.workflow.id}/publish`,{expectedDraftRevision:1});versionId=p.version.id;}
 const b=await api<{id:string}>(d,"/api/workflow-bindings",{workflowVersionId:versionId,sessionId,deliveryMode:"preview"});
 const r=await api<{run:{id:string}}>(d,`/api/workflow-bindings/${b.id}/submit`,{requestId:"cr-initial"});
 return {id:r.run.id,bindingId:b.id,sessionId,cwd:session.cwd};
}
const detail=(d:DaemonHandle,id:string)=>api<WorkflowRunDetail>(d,`/api/workflow-runs/${id}`);
async function shot(page:Page,name:string){if(!process.env.MC_E2E_EVIDENCE)return;const dir=artifactsDir("coderabbit-workflows");mkdirSync(dir,{recursive:true});await page.screenshot({path:`${dir}${name}.png`,fullPage:true,mask:[page.locator(".wf-run-worklist-row-line").filter({hasText:/^\/(?:Users|home|private|tmp)\//})]});}

test.describe("pooled CodeRabbit cleanup", () => {
 test.use({ daemonEnv: {
  MC_E2E_GIT_CHECK_HAND_BACK_TIMEOUT: "1",
  MISSION_WORKTREE_SWEEP_MS: "30000",
  MISSION_WORKFLOW_SWEEP_MS: "1000",
 } });

 test("reports a proved review while its worktree returns after a network probe timeout", async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  yaml(daemon, "reviews: {}");
  writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ mode: "clean" }));
  const { id } = await start(dashboard, daemon, { maxRuns: 1 });
  await expect.poll(async () => (await detail(daemon, id)).run.status, { timeout: 90_000 }).toBe("completed");
  const completed = await detail(daemon, id);
  const attempt = completed.attempts.find(attempt => attempt.nodeId === "cr")!;
  expect(attempt.output).toMatchObject({
   status: "passed",
   review: { status: "complete" },
   handBack: { ok: false, reason: expect.stringContaining("network probe timeout") },
  });
  await dashboard.goto(`${daemon.baseURL}/#/runs/${id}`);
  const main = dashboard.getByRole("main");
  const handBackNotice = main.getByRole("status").filter({
   hasText: "Its worktree could not be handed back when the check finished. The result stands",
  });
  await expect(handBackNotice).toBeVisible();
  await expect(main).toContainText("Complete CodeRabbit review");
  if (process.env.MC_E2E_EVIDENCE === "1") {
   await dashboard.setViewportSize({ width: 1280, height: 1024 });
   await handBackNotice.scrollIntoViewIfNeeded();
   await expect(handBackNotice).toBeInViewport({ ratio: 1 });
   await shot(dashboard, "proved-review-hand-back-in-view");
  }

  await expect.poll(() => withDaemonDb(daemon, db => db.prepare(
   "SELECT cleanup_state FROM workflow_check_leases WHERE attempt_id = ?",
  ).get(attempt.id)), { timeout: 150_000 }).toMatchObject({ cleanup_state: "returned" });
  expect((await detail(daemon, id)).attempts.filter(attempt => attempt.nodeId === "cr")).toHaveLength(1);
 });
});

test("Library typed tuning saves, reloads and removes without changing YAML enablement; policies are derived",async({dashboard,daemon})=>{
 yaml(daemon, "reviews: {}");
 await dashboard.goto(`${daemon.baseURL}/#/library/commands/coderabbit`);
 await expect(dashboard.getByLabel("How often this Command may run")).toHaveValue("10");
 await expect(dashboard.getByLabel("If the command is unavailable")).toBeDisabled();
 await expect(dashboard.getByLabel("When the run budget is exhausted")).toBeDisabled();
 await expect(dashboard.getByRole("region",{name:"CodeRabbit tuning"})).toContainText("unless the YAML turns it off");
 const defaultCommand = dashboard.getByLabel("Default CodeRabbit command");
 await expect(defaultCommand).toHaveAttribute("placeholder", "coderabbit review --deep");
 const allowanceHelp = dashboard.locator(".wf-command-budget")
  .filter({ hasText: "Reported infrastructure failures return their slot." });
 await expect(allowanceHelp).toContainText("CodeRabbit skips with a warning unless a review is still incomplete.");
 await expect(allowanceHelp).toContainText("An incomplete review blocks the run. Raise the allowance and submit a new round to continue.");
 await expect(allowanceHelp).toContainText("Retrying the same submission uses its original allowance.");
 if (process.env.MC_E2E_EVIDENCE) {
  const dir = artifactsDir("coderabbit-workflows");
  mkdirSync(dir, { recursive: true });
  await allowanceHelp.screenshot({ path: `${dir}library-allowance.png` });
 }
 await defaultCommand.fill("coderabbit review --fresh");
 await dashboard.getByLabel("Repository root for CodeRabbit tuning").fill(daemon.repo);await dashboard.keyboard.press("Escape");
 await dashboard.getByRole("button",{name:"Add repository tuning"}).click();
 await dashboard.getByLabel(`Base ref for ${daemon.repo}`).fill("main");await dashboard.getByLabel(`Severity for ${daemon.repo}`).selectOption("minor");
 const repoCommand = dashboard.getByLabel(`CodeRabbit command for ${daemon.repo}`);
 await expect(repoCommand).toHaveAttribute("placeholder", "coderabbit review --fresh");
 await repoCommand.fill("coderabbit review --use-credits");
 await dashboard.getByRole("button",{name:"Save Command"}).click();
 await expect(dashboard.getByRole("alert")).toContainText("Mission Control adds the workflow review flags");
 await repoCommand.fill("coderabbit review");
 await dashboard.getByRole("button",{name:"Save Command"}).click();await expect(dashboard.getByRole("button",{name:"Save Command"})).toBeDisabled();await dashboard.reload();
 await expect(dashboard.getByLabel(`Base ref for ${daemon.repo}`)).toHaveValue("main");await expect(dashboard.getByLabel(`Severity for ${daemon.repo}`)).toHaveValue("minor");
 await expect(defaultCommand).toHaveValue("coderabbit review --fresh");
 await expect(repoCommand).toHaveValue("coderabbit review");
 await expect(dashboard.locator(".wf-command-review-rule .wf-command-preview")).toContainText("coderabbit review --agent --gate minor --committed");
 await dashboard.getByLabel(`Base ref for ${daemon.repo}`).fill("temporary");
 await dashboard.getByLabel(`Base ref for ${daemon.repo}`).fill("main");
 await expect(dashboard.getByRole("button",{name:"Save Command"})).toBeDisabled();
 await dashboard.getByLabel(`Base ref for ${daemon.repo}`).scrollIntoViewIfNeeded();
 expect(await dashboard.locator(".wf-command-review-rule").evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 if (process.env.MC_E2E_EVIDENCE) {
  const dir = artifactsDir("coderabbit-workflows");
  mkdirSync(dir, { recursive: true });
  await dashboard.getByRole("region", { name: "CodeRabbit tuning" }).screenshot({ path: `${dir}library-tuning.png` });
 }
 await dashboard.goto(`${daemon.baseURL}/#/fleet`);
 const run = await start(dashboard, daemon);
 await expect.poll(async () => (await detail(daemon, run.id)).attempts.find(a => a.nodeId === "cr")?.output).toMatchObject({ status: "passed" });
 const calls = readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
 const review = calls.find(call => call.args[0] === "review");
 expect(review.args).toEqual(["review", "--agent", "--gate", "minor", "--committed", "--base-commit", expect.stringMatching(/^[a-f0-9]{40}$/)]);
 await dashboard.goto(`${daemon.baseURL}/#/library/commands/coderabbit`);
 await dashboard.getByRole("button",{name:"Remove tuning"}).click();await dashboard.getByRole("button",{name:"Save Command"}).click();
 await expect.poll(async()=>((await api<{overrides:unknown[]}>(daemon,"/api/workflow-commands/coderabbit")).overrides.length)).toBe(0);
});

test("clearing only the repository CodeRabbit command inherits the default after reload", async ({ dashboard, daemon }) => {
 const endpoint = "/api/workflow-commands/coderabbit";
 const command = await api<WorkflowCommandView>(daemon, endpoint);
 await api(daemon, endpoint, {
  ...command,
  expectedRevision: command.revision,
  defaultCommand: ["coderabbit", "review", "--fresh"],
  overrides: [{
   repoRoot: daemon.repo,
   command: [],
   review: { kind: "coderabbit", baseRef: "main", severity: "minor", command: ["coderabbit", "review", "--deep"] },
  }],
 }, "PUT");

 await dashboard.goto(`${daemon.baseURL}/#/library/commands/coderabbit`);
 const repositoryCommand = dashboard.getByLabel(`CodeRabbit command for ${daemon.repo}`);
 const save = dashboard.getByRole("button", { name: "Save Command" });
 await expect(repositoryCommand).toHaveValue("coderabbit review --deep");
 await repositoryCommand.clear();
 await save.click();
 await expect(save).toBeDisabled();
 await dashboard.reload();

 await expect(repositoryCommand).toHaveValue("");
 await expect(dashboard.getByLabel(`Base ref for ${daemon.repo}`)).toHaveValue("main");
 await expect(dashboard.getByLabel(`Severity for ${daemon.repo}`)).toHaveValue("minor");
 await expect(dashboard.locator(".wf-command-review-rule .wf-command-preview")).toContainText(
  'coderabbit review --fresh --agent --gate minor --committed --base-commit "<merge-base of main>"',
 );
 if (process.env.MC_E2E_EVIDENCE) {
  const dir = artifactsDir("coderabbit-workflows");
  mkdirSync(dir, { recursive: true });
  await dashboard.getByRole("region", { name: "CodeRabbit tuning" }).screenshot({ path: `${dir}library-inherited-command.png` });
 }
});

for(const [name,source] of [["missing",null],["false","reviews: {auto_review: {enabled: false}}"],["invalid","reviews: ["]] as const) test(`${name} YAML warns and skips in an arbitrary custom workflow`,async({dashboard,daemon})=>{
 yaml(daemon,source);const r=await start(dashboard,daemon);
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="cr")?.output;}).toMatchObject({status:"skipped",warning:expect.any(String)});
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);await expect(dashboard.getByRole("main")).toContainText("Warning:");
 if(name==="invalid")await expect(dashboard.getByRole("main")).toContainText("Error: Invalid CodeRabbit YAML");
 const log=readFileSync(join(daemon.recordDir,"coderabbit.jsonl"),"utf8");expect(log).not.toContain('"review"');await dashboard.locator(".wf-run-summary").filter({hasText:"Warning:"}).scrollIntoViewIfNeeded();await shot(dashboard,`yaml-${name}`);
});

test("YAML enabled without override executes, retains early/advisory findings beyond raw cap and presents repair reader",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({mode:"findings",largeRaw:true}));
 const r=await start(dashboard,daemon);await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="cr")?.output;},{timeout:60000}).toMatchObject({status:"failed",review:{counts:{major:1,minor:1}}});
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);await expect(dashboard.getByRole("main")).toContainText("Early retained finding");
 await dashboard.getByRole("button",{name:/Load findings/}).click();await expect(dashboard.locator(".wf-run-command-artifact pre")).toContainText("Advisory retained finding");await shot(dashboard,"retained-findings");
 const d=await detail(daemon,r.id);const a=d.attempts.find(a=>a.nodeId==="cr")!;expect(JSON.stringify(a.verdict)).toContain("read_workflow_command_output");expect(JSON.stringify(a.verdict)).toContain("Verify each claim");
 const calls=readFileSync(join(daemon.recordDir,"coderabbit.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
 const review=calls.find(c=>c.args[0]==="review");expect(review.autoUpdate).toBe("true");expect(review.home).toBe(daemon.home);expect(review.args).toContain("--deep");expect(review.args).not.toContain("--use-credits");expect(review.args).not.toContain("--api-key");
 // A repair submission refreshes YAML, while history retains the original enabled snapshot.
 writeFileSync(join(r.cwd,".coderabbit.yaml"),"reviews: {auto_review: {enabled: false}}\n");
 execFileSync("git",["-C",r.cwd,"add",".coderabbit.yaml"]);
 execFileSync("git",["-C",r.cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.com","-c","commit.gpgsign=false","commit","-qm","Disable review in repair submission"]);
 await api(daemon,`/api/workflow-runs/${r.id}/resubmit`,{requestId:"yaml-repair-disabled"});
 await expect.poll(async()=>{const next=await detail(daemon,r.id);return next.attempts.filter(a=>a.nodeId==="cr").at(-1)?.output;},{timeout:60000}).toMatchObject({status:"skipped",review:{comparison:{yaml:{enabled:false}}}});
 const next=await detail(daemon,r.id);
 const retained=next.attempts.find(attempt=>attempt.id===a.id)!.output as {review:{comparison:{yaml:{enabled:boolean}}}};
 expect(retained.review.comparison.yaml.enabled).toBe(true);
 expect(readFileSync(join(daemon.recordDir,"coderabbit.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s)).filter(call=>call.args[0]==="review")).toHaveLength(1);

});

test("many findings keep the recorded outcome valid for downstream workflow evidence",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({longTitles:true}));
 const r=await start(dashboard,daemon);
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="cr")?.output;},{timeout:60000}).toMatchObject({status:"failed",review:{counts:{major:8}}});
 const d=await detail(daemon,r.id);const output=d.attempts.find(a=>a.nodeId==="cr")!.output as {note:string};
 expect(output.note.length).toBeLessThanOrEqual(WORKFLOW_EXECUTION_LIMITS.verdictSummary);
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await dashboard.getByRole("button",{name:/Load findings/}).click();
 await expect(dashboard.locator(".wf-run-command-artifact pre")).toContainText("Finding 8:");
});

test("enabled unavailable trust block links to Setup and shows version/auth diagnostics",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({unauthenticated:true}));const r=await start(dashboard,daemon,{checks:false});
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="cr")?.state;}).toBe("error");
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);await dashboard.getByRole("link",{name:"Settings > Setup"}).click();
 await expect(dashboard).toHaveURL(/#\/settings\/setup/);await dashboard.getByRole("button",{name:/Agent extensions:/}).click();await expect(dashboard.getByRole("main")).toContainText("CodeRabbit CLI");await expect(dashboard.getByRole("main")).toContainText("authentication");await shot(dashboard,"setup-auth");
});

test("duplicate CodeRabbit nodes share one allowance and exhausted gate warns in a grouped stage",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");const r=await start(dashboard,daemon,{group:true,maxRuns:1});
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.filter(a=>a.nodeId==="cr"||a.nodeId==="cr2").map(a=>(a.output as {status?:string})?.status).sort();},{timeout:60000}).toEqual(["budget_spent","passed"]);
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 const notice = dashboard.getByRole("region", { name: "Rounds" }).getByRole("status")
  .filter({ hasText: "CodeRabbit review skipped because the run allowance is exhausted." });
 await expect(notice).toBeVisible();
 await notice.scrollIntoViewIfNeeded();
 await expect(notice).toBeInViewport();
 await shot(dashboard, "round-allowance-warning");
 await dashboard.getByRole("button",{name:/^Skipped Command · coderabbit/}).click();await expect(dashboard.getByRole("main")).toContainText("allowance exhausted");await dashboard.locator(".wf-run-summary").filter({hasText:"allowance exhausted"}).scrollIntoViewIfNeeded();await shot(dashboard,"shared-exhaustion");
});

test("incomplete vendor result blocks without repair and retains findings access",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({mode:"incomplete",retryAfterSeconds:0}));const r=await start(dashboard,daemon);
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="cr")?.state;},{timeout:60000}).toBe("error");
 const d=await detail(daemon,r.id);expect(d.attempts.find(a=>a.nodeId==="cr")!.verdict).toBeNull();
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);await expect(dashboard.getByRole("link",{name:"Settings > Setup"})).toBeVisible();await expect(dashboard.getByRole("main")).toContainText("incomplete");await dashboard.getByRole("link",{name:"Settings > Setup"}).scrollIntoViewIfNeeded();await shot(dashboard,"incomplete-block");
 writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({mode:"clean"}));
 await dashboard.getByRole("button",{name:/Retry the failed call/}).click();
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.filter(a=>a.nodeId==="cr").at(-1)?.output;},{timeout:60000}).toMatchObject({status:"passed"});
 await expect(dashboard.getByRole("main")).toContainText("Complete CodeRabbit review");
});

test("Retry resolves a corrected comparison on the same submission without spending failed preflight allowance", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 const r = await start(dashboard, daemon, { missingBase: true });
 await expect.poll(async () => (await detail(daemon, r.id)).run.status, { timeout: 60_000 }).toBe("blocked");
 const before = await detail(daemon, r.id);
 const failed = before.attempts.find(a => a.nodeId === "cr")!;
 expect(failed.state).toBe("error");
 expect(failed.output).toMatchObject({ review: { comparison: { error: expect.stringContaining("explicit baseRef") } } });
 expect(readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8")).not.toContain('"review"');
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await expect(dashboard.getByRole("main")).toContainText("explicit baseRef");
 await expect(dashboard.getByRole("main")).toContainText("then retry");
 await shot(dashboard, "comparison-retry-blocked");
 git(daemon, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
 await dashboard.getByRole("button", { name: /Retry the failed call/ }).click();
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr").at(-1)?.output,
  { timeout: 60_000 }).toMatchObject({ status: "passed", review: { remainingRuns: 9, comparison: { error: null } } });
 const after = await detail(daemon, r.id);
 expect(after.submissions.map(s => s.id)).toEqual(before.submissions.map(s => s.id));
 expect(after.attempts.find(a => a.id === failed.id)!.output).toEqual(failed.output);
 await expect(dashboard.getByRole("main")).toContainText("Complete CodeRabbit review");
 await shot(dashboard, "comparison-retry-recovered");
 const calls = readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
 expect(calls.filter(c => c.args[0] === "review")).toHaveLength(1);
});

test("a passing gate without an explicit coverage count remains incomplete", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ omitCoverage: true }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")?.state,
  { timeout: 60_000 }).toBe("error");
 const attempt = (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")!;
 expect(attempt.verdict).toBeNull();
 expect(attempt.output).toMatchObject({ review: { status: "incomplete" } });
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await expect(dashboard.getByRole("main")).toContainText("CodeRabbit completion reported no review coverage");
 // The CLI is installed and signed in, so Setup would show nothing wrong. Point at the output.
 await expect(dashboard.getByRole("main")).toContainText("Inspect this attempt's retained CodeRabbit output");
 await expect(dashboard.getByRole("link", { name: "Settings > Setup" })).toHaveCount(0);
 await dashboard.getByText(/Inspect this attempt's retained CodeRabbit output/).first().scrollIntoViewIfNeeded();
 await shot(dashboard, "missing-coverage-incomplete-r2");
});

test("a CLI 0.9.2 completion that lists reviewed files passes when it covers the pinned comparison", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: "all" }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")?.output,
  { timeout: 60_000 }).toMatchObject({ status: "passed", review: { status: "complete", remainingRuns: 9 } });
 expect((await detail(daemon, r.id)).run.status).toBe("completed");
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await expect(dashboard.getByRole("main")).toContainText("Complete CodeRabbit review: 0 findings");
 const rounds = dashboard.getByRole("region", { name: "Rounds" });
 await expect(rounds).toBeVisible();
 await expect(rounds.getByText("CodeRabbit review skipped because the run allowance is exhausted.", { exact: true })).toHaveCount(0);
 await expect(dashboard.getByRole("main")).not.toContainText("Invalid CodeRabbit completion/gate");
 await shot(dashboard, "reviewed-files-complete");
});

test("a CLI 0.9.2 completion that skipped a changed file blocks with its coverage gap, not a Setup link", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: "missing-one" }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")?.state,
  { timeout: 60_000 }).toBe("error");
 const attempt = (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")!;
 expect(attempt.verdict).toBeNull();
 expect(attempt.output).toMatchObject({ review: { status: "incomplete" } });
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await expect(dashboard.getByRole("main")).toContainText(/CodeRabbit review coverage disagrees with the pinned comparison: 1 of \d+ changed files not reviewed/);
 await expect(dashboard.getByRole("link", { name: "Settings > Setup" })).toHaveCount(0);
 await dashboard.getByText(/Inspect this attempt's retained CodeRabbit output/).first().scrollIntoViewIfNeeded();
 await shot(dashboard, "reviewed-files-gap");
});


test("the new No-Mistakes stage uses YAML defaults without tuning",async({dashboard,daemon})=>{
 yaml(daemon,null);const r=await start(dashboard,daemon,{builtIn:true});
 // Exercise the shipped graph with its evidence policy intact. This fixture explicitly
 // continues past the unrelated evidence preflight using the operator control.
 await expect.poll(async()=>(await detail(daemon,r.id)).run.status,{timeout:60000}).toBe("waiting_for_evidence_readiness");
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await dashboard.getByRole("tab",{name:/^Evidence/}).click();
 await dashboard.getByRole("button",{name:"Continue to review"}).click();
 await expect.poll(async()=>{const d=await detail(daemon,r.id);return d.attempts.find(a=>a.nodeId==="nmr-check-coderabbit")?.output;},{timeout:60000}).toMatchObject({status:"skipped",warning:expect.any(String)});
 // The graph keeps going after the skip, and the run settles a moment later. Settling adds the
 // run's attention banner above the tabs, so a click made while it lands hits a moving target:
 // the Review worklist click missed that way on CI. Read the page only once the run is still.
 await expect.poll(async()=>(await detail(daemon,r.id)).run.status,{timeout:60000}).not.toMatch(/^(capturing|running)$/);
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await dashboard.reload();
 const worklistTab = dashboard.getByRole("tab", { name: /^Review worklist/ });
 await worklistTab.click();
 await expect(worklistTab).toHaveAttribute("aria-selected", "true");
 // A stage selection from Evidence must also open its detail in the worklist.
 await dashboard.getByRole("tab", { name: /^Evidence/ }).click();
 await expect(dashboard.getByRole("tabpanel", { name: /^Evidence/ })).toBeVisible();
 const pipeline = dashboard.getByRole("group", { name: "Workflow run pipeline" });
 await pipeline.getByRole("button", { name: /^Command · coderabbit .*Skipped/ }).click();
 await expect(worklistTab).toHaveAttribute("aria-selected", "true");
 const warning = "Neither root .coderabbit.yaml nor .coderabbit.config.ts exists";
 const summary = dashboard.getByRole("region", { name: "Review worklist" }).getByRole("status").filter({hasText: warning});
 await expect(summary).toContainText(warning);
 await summary.scrollIntoViewIfNeeded();
 await shot(dashboard, "no-mistakes-yaml-gate");
});

test("No-Mistakes runs its enabled CodeRabbit stage with --deep by default", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {}");
 const run = await start(dashboard, daemon, { builtIn: true });
 await expect.poll(async () => (await detail(daemon, run.id)).run.status).toBe("waiting_for_evidence_readiness");
 await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
 await dashboard.getByRole("tab", { name: /^Evidence/ }).click();
 await dashboard.getByRole("button", { name: "Continue to review" }).click();
 await expect.poll(async () => (await detail(daemon, run.id)).attempts.find(a => a.nodeId === "nmr-check-coderabbit")?.output,
  { timeout: 60_000 }).toMatchObject({ status: "passed", command: expect.arrayContaining(["--deep", "--agent", "--committed"]) });
});

test("an existing binding stays on No-Mistakes version 21 and never gains CodeRabbit implicitly",async({dashboard,daemon})=>{
 yaml(daemon,"reviews: {auto_review: {enabled: true}}");const r=await start(dashboard,daemon,{builtIn:true,version:21});
 const binding=(await api<Array<{id:string;workflowVersionId:string}>>(daemon,"/api/workflow-bindings")).find(b=>b.id===r.bindingId)!;expect(binding.workflowVersionId).toBe("builtin-workflow:no-mistakes-review@21");
 const old=await api<{graph:{nodes:Array<{id:string}>}}>(daemon,"/api/workflows/builtin-workflow:no-mistakes-review/versions/21");expect(old.graph.nodes.some(n=>n.id==="nmr-check-coderabbit")).toBe(false);
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);await expect(dashboard.getByRole("main")).toContainText("v21");
 expect((await detail(daemon,r.id)).run.workflowVersionId).toBe(binding.workflowVersionId);
 await expect.poll(async()=>(await detail(daemon,r.id)).submissions[0]!.context,{timeout:60000}).toHaveProperty("evidence");
 expect((await detail(daemon,r.id)).submissions[0]!.context).not.toHaveProperty("evidence.coderabbit");
});

test("Setup reports an old CLI and a corrected stored-auth state without starting a review",async({dashboard,daemon})=>{
 writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({old:true}));
 await dashboard.goto(`${daemon.baseURL}/#/settings/setup`);await dashboard.getByRole("button",{name:/Agent extensions:/}).click();await expect(dashboard.getByRole("main")).toContainText("is older than 0.9.1. Upgrade that binary, or set MISSION_CODERABBIT_BIN to a newer CLI");
 const cliRow=dashboard.locator('[data-anchor="setup/dependency-coderabbit-cli"]');await expect(cliRow.getByRole("link",{name:"Open the CodeRabbit CLI guide"})).toBeVisible();await expect(cliRow).not.toContainText("brew install --cask coderabbit");
 writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({unauthenticated:true}));
 await dashboard.getByRole("button",{name:/Re-check/}).click();await expect(dashboard.getByRole("main")).toContainText("The CodeRabbit CLI is installed but not signed in.");
 writeFileSync(join(daemon.home,"coderabbit-script.json"),JSON.stringify({}));await dashboard.getByRole("button",{name:/Re-check/}).click();
 await expect(dashboard.getByRole("main")).not.toContainText("The CodeRabbit CLI is installed but not signed in.");await expect(dashboard.getByRole("main")).toContainText("CodeRabbit 0.9.1");await expect(dashboard.getByRole("main")).toContainText("Stored CodeRabbit authentication is ready");await shot(dashboard,"setup-ready");
 expect(readFileSync(join(daemon.recordDir,"coderabbit.jsonl"),"utf8")).not.toContain('"review"');
});

test("an arbitrary workflow's graph palette authors CodeRabbit and explains its YAML defaults",async({dashboard,daemon})=>{
 const w=await api<{workflow:{id:string}}>(daemon,"/api/workflows",{name:"CodeRabbit palette fixture"});
 await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${w.workflow.id}`);
 await dashboard.getByRole("button",{name:/^Graph/}).click();
 const palette=dashboard.getByRole("complementary",{name:"Workflow library and node palette"});
 await palette.getByLabel("Slot for new Command node").selectOption("coderabbit");
 await expect(palette).toContainText("without a Library override");await expect(palette).toContainText("incomplete review blocks");
 await palette.getByRole("button",{name:"＋ Command"}).click();await expect(dashboard.getByLabel("Workflow graph")).toContainText("Command · coderabbit");
 await expect.poll(async()=>{const d=await api<{workflow:{draft:{nodes:Array<{kind:string;slot?:string}>}}}>(daemon,`/api/workflows/${w.workflow.id}`);return d.workflow.draft.nodes.filter(n=>n.kind==="check").map(n=>n.slot);}).toEqual(["coderabbit"]);
 await shot(dashboard,"custom-graph-authoring");
});

test("exhausted incomplete review needs a fresh submission with an increased allowance", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ omitCoverage: true }));
 const r = await start(dashboard, daemon, { maxRuns: 1 });
 await expect.poll(async () => (await detail(daemon, r.id)).run.status, { timeout: 60_000 }).toBe("blocked");
 await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
 await dashboard.getByRole("button", { name: /Retry the failed call/ }).click();
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr")).toHaveLength(2);
 const guidance = "raise the run allowance in Library > Commands, then submit a new round";
 const message = dashboard.locator(".wf-run-error").filter({ hasText: guidance }).first();
 await expect(message).toContainText("allowance is exhausted");
 await message.scrollIntoViewIfNeeded();
 await expect(message).toBeInViewport({ ratio: 1 });
 await shot(dashboard, "incomplete-allowance-guidance");
 const allowance = async (maxRuns: number) => {
  const command = await api<Record<string, unknown>>(daemon, "/api/workflow-commands/coderabbit");
  await api(daemon, "/api/workflow-commands/coderabbit", { ...command, expectedRevision: command.revision, maxRuns }, "PUT");
 };
 const resubmit = (requestId: string) => api(daemon, `/api/workflow-runs/${r.id}/resubmit`, { requestId, resubmitUnchanged: true });
 const reviews = () => readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n")
  .map(line => JSON.parse(line)).filter(call => call.args[0] === "review");
 // A catalog edit cannot change the comparison frozen by this submission.
 await allowance(2);
 await dashboard.getByRole("button", { name: /Retry the failed call/ }).click();
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr")).toHaveLength(3);
 await expect.poll(async () => (await detail(daemon, r.id)).run.status).toBe("blocked");
 await expect(dashboard.getByRole("main")).toContainText(guidance);
 expect(reviews()).toHaveLength(1);
 // Resubmitting alone must not turn the exhausted, incomplete review into a pass.
 await allowance(1);
 await resubmit("cr-allowance-unchanged");
 await expect.poll(async () => (await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr")).toHaveLength(4);
 await expect.poll(async () => (await detail(daemon, r.id)).run.status).toBe("blocked");
 expect((await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr").every(a => a.verdict === null)).toBe(true);
 expect(reviews()).toHaveLength(1);
 // Follow the rendered remedy: a new round captures the explicitly increased allowance.
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ mode: "clean" }));
 await allowance(2);
 await resubmit("cr-allowance-increased");
 await expect.poll(async () => (await detail(daemon, r.id)).run.status, { timeout: 60_000 }).toBe("completed");
 await expect(dashboard.getByRole("main")).toContainText("Complete CodeRabbit review");
 expect(reviews()).toHaveLength(2);
 expect(reviews().every(call => !call.args.includes("--use-credits"))).toBe(true);
 await shot(dashboard, "incomplete-allowance-recovered");
});

for (const [name, failures] of [["recovers with one slot", 1], ["retry limit", 3]] as const) {
 test(`recoverable connection ${name} preserves the review gate`, async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  yaml(daemon, "reviews: {auto_review: {enabled: true}}");
  writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ connectionFailures: failures }));
  const r = await start(dashboard, daemon, { maxRuns: 1 });
  await expect.poll(async () => (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")?.state,
   { timeout: 60_000 }).toBe("error");
  const first = (await detail(daemon, r.id)).attempts.find(a => a.nodeId === "cr")!;
  expect(first.verdict).toBeNull();
  expect(first.output).toMatchObject({ review: { status: "incomplete", remainingRuns: 1 } });
  await dashboard.goto(`${daemon.baseURL}/#/runs/${r.id}`);
  if (name === "recovers with one slot") {
   // Pin the regression to the observable blocked gate, before inspecting retry metadata.
   await shot(dashboard, "connection-recovers-initial");
   expect((await detail(daemon, r.id)).run.status, "a recoverable disconnect must keep the workflow running for automatic retry").toBe("running");
  }
  expect(first.output).toMatchObject({ review: { retryableConnection: true } });
  await expect.poll(async () => (await detail(daemon, r.id)).run.status,
   { timeout: 180_000 }).toBe(name === "recovers with one slot" ? "completed" : "blocked");
  const d = await detail(daemon, r.id);
  const attempts = d.attempts.filter(a => a.nodeId === "cr");
  expect(attempts).toHaveLength(name === "recovers with one slot" ? 2 : 3);
  for (const attempt of attempts) {
   expect((attempt.output as {review:{comparison:unknown}}).review.comparison)
    .toEqual((first.output as {review:{comparison:unknown}}).review.comparison);
  }
  if (name === "recovers with one slot") {
   await expect(dashboard.getByRole("main")).toContainText("Complete CodeRabbit review");
   expect(attempts.at(-1)?.output).toMatchObject({ status: "passed", review: { remainingRuns: 0 } });
  } else {
   await expect(dashboard.getByRole("main")).toContainText("WebSocket closed");
   await expect(dashboard.getByRole("main")).toContainText("Automatic connection retry limit reached");
   await expect(dashboard.getByRole("button", {name: /Retry the failed call/})).toBeVisible();
   expect(attempts.every(a => a.verdict === null)).toBe(true);
  }
  await expect(dashboard.getByRole("link", {name: "Settings > Setup"})).toHaveCount(0);
  const calls = readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
  const reviews = calls.filter(c => c.args[0] === "review");
  expect(reviews).toHaveLength(attempts.length);
  expect(reviews.every(c => JSON.stringify(c.args) === JSON.stringify(reviews[0].args))).toBe(true);
  expect(reviews.every(c => !c.args.includes("--use-credits"))).toBe(true);
  if (name === "retry limit") {
   const message = dashboard.locator(".wf-run-error").filter({ hasText: "Automatic connection retry limit reached" }).first();
   await expect(message).toContainText("WebSocket closed");
   await expect(message).toContainText("Inspect retained output and retry after connectivity recovers");
   await message.scrollIntoViewIfNeeded();
   await expect(message).toBeInViewport({ ratio: 1 });
   await shot(dashboard, "connection-retry-limit-detail-r2");
  } else {
   await shot(dashboard, `connection-${name.replaceAll(" ", "-")}`);
  }
 });
}

// CLI 0.9.5 can finish a review (`complete`, outcome completed) whose gate is "incomplete" because
// it could not verify some findings. Verified findings decide the review; unverified ones are
// advisory, shown on the card and handed to the session labelled, and never block.
async function shotUnverified(page: Page, name: string) {
 if (!process.env.MC_E2E_EVIDENCE) return;
 const dir = artifactsDir("coderabbit-unverified");
 mkdirSync(dir, { recursive: true });
 await page.screenshot({ path: dir + name + ".png", fullPage: true, mask: [page.locator(".wf-run-worklist-row-line").filter({ hasText: /^\/(?:Users|home|private|tmp)\// })] });
}
const reviewCalls = (d: DaemonHandle) => readFileSync(join(d.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.args[0] === "review");
const crAttempt = async (d: DaemonHandle, id: string) => (await detail(d, id)).attempts.find(a => a.nodeId === "cr")!;
/**
 * One retained-output read, as each kind of caller makes it. Only the dashboard's own page (a same-origin
 * browser fetch) is the operator; the MCP tool names the session audience; and an agent calling the
 * API directly - with the machine token, or with nothing at all - is never the operator.
 */
type Reader = "operator" | "mcp-tool" | "machine-token" | "bare-client";
async function readRetained(page: Page, d: DaemonHandle, url: string, who: Reader): Promise<{ status: number; body: string }> {
 if (who === "operator") {
  return await page.evaluate(async (target) => { const r = await fetch(target); return { status: r.status, body: await r.text() }; }, url);
 }
 const target = who === "mcp-tool" ? url + (url.includes("?") ? "&" : "?") + "audience=session" : url;
 const headers: Record<string, string> = who === "machine-token" ? { "x-harness-token": readFileSync(join(d.home, "token"), "utf8").trim() } : {};
 const response = await fetch(d.baseURL + target, { headers });
 return { status: response.status, body: await response.text() };
}
/** The cr attempt as the operator's dashboard reads it, unverified count and warning included. */
const crAttemptAsOperator = async (page: Page, d: DaemonHandle, id: string) => {
 const read = await readRetained(page, d, "/api/workflow-runs/" + id, "operator");
 return (JSON.parse(read.body) as WorkflowRunDetail).attempts.find(a => a.nodeId === "cr");
};
/**
 * Run detail as two kinds of caller read it. The operator's dashboard gets the cause with its counts; a
 * session (machine token, or nothing at all) gets the same incomplete status in safe wording and no
 * mention of unverified findings anywhere in the record.
 */
async function expectBothViews(page: Page, d: DaemonHandle, runId: string, operatorCause: string) {
 const operatorDetail = await readRetained(page, d, "/api/workflow-runs/" + runId, "operator");
 expect(operatorDetail.body).toContain(operatorCause);
 for (const who of ["machine-token", "bare-client"] as const) {
  const read = await readRetained(page, d, "/api/workflow-runs/" + runId, who);
  expect(read.status, who).toBe(200);
  const detailBody = JSON.parse(read.body) as WorkflowRunDetail;
  const cr = detailBody.attempts.find(a => a.nodeId === "cr")!;
  expect(cr.state, who).toBe("error");
  const review = (cr.output as { review: { status: string; diagnostic: string } }).review;
  expect(review.status, who).toBe("incomplete");
  expect(review.diagnostic, who).toContain("did not complete consistently");
  expect(read.body, who).not.toContain(operatorCause);
  // The attempt's own error text and every event payload are the same record, so none of them says it either.
  expect(JSON.stringify([cr.error, cr.output, detailBody.events ?? []]), who).not.toMatch(/unverified/i);
 }
}
const outputUrl = (runId: string, attemptId: string, artifactId: string) => "/api/workflow-runs/" + runId + "/attempts/" + attemptId + "/command-output/" + artifactId;
type UnverifiedOutput = { status: string; warning?: string; exitCode: number; review: { status: string; unverified?: number; diagnostic: string; counts: Record<string, number>; remainingRuns?: number } };

for (const { name, script, warning, chip, shotName } of [
 { name: "only unverified findings", script: { reviewedFiles: true, unverified: 2 }, shotName: "after-only-unverified",
  warning: /could not verify any of its 2 findings, so nothing in this review was verified/, chip: "Passed with warning" },
 { name: "verified minor findings plus unverified findings", script: { reviewedFiles: true, verifiedSeverities: ["minor"], unverified: 1 }, shotName: "after-minor-plus-unverified",
  warning: /1 finding could not be verified by CodeRabbit and was not counted toward the gate/, chip: "Passed with warning" },
] as const) {
 test(`a review that finishes with ${name} passes with a visible warning and spends one run`, async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  yaml(daemon, "reviews: {auto_review: {enabled: true}}");
  writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify(script));
  const r = await start(dashboard, daemon);
  await expect.poll(async () => (await detail(daemon, r.id)).run.status, { timeout: 90_000 }).toBe("completed");
  const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
  const output = attempt.output as UnverifiedOutput;
  expect(output.status).toBe("passed");
  expect(output.warning).toMatch(warning);
  // The CLI's exit code for this case is scriptable in the fake; the default is its failure code.
  expect(output.exitCode).toBe(1);
  expect(output.review).toMatchObject({ status: "complete", unverified: script.unverified, remainingRuns: 9 });
  expect(output.review.counts.major).toBe(0);
  // Unverified findings are for the operator only: nothing the session or a reviewer reads carries them.
  const sessionFacing = JSON.stringify([attempt.verdict, output.note]);
  expect(attempt.verdict).toMatchObject({ verdict: "pass" });
  expect(sessionFacing).not.toMatch(/unverified|could not verify|Synthetic unverified/i);
  expect((await detail(daemon, r.id)).deliveries).toHaveLength(0);
  // One execution only: no retry was spent and no fix round was started.
  expect(reviewCalls(daemon)).toHaveLength(1);
  expect((await detail(daemon, r.id)).attempts.filter(a => a.nodeId === "cr")).toHaveLength(1);

  await dashboard.setViewportSize({ width: 1280, height: 1000 });
  await dashboard.goto(daemon.baseURL + "/#/runs/" + r.id);
  const main = dashboard.getByRole("main");
  await expect(main).not.toContainText("did not complete");
  await expect(dashboard.getByRole("link", { name: "Settings > Setup" })).toHaveCount(0);
  const card = main.locator(".wf-run-check").filter({ hasText: "Command · coderabbit" });
  await expect(card.locator(".workflow-chip").first()).toHaveText(chip);
  // The detail agrees with the exit code recorded for the attempt and shown beside it: the CLI exited non-zero
  // and the verified findings, not that code, decided the pass.
  await expect(card).toContainText("exit " + output.exitCode);
  await expect(main.getByText("exit " + output.exitCode).first()).toBeVisible();
  const detailSentence = card.locator(".wf-run-check-sentence");
  await expect(detailSentence).toContainText("exited with code " + output.exitCode);
  await expect(detailSentence).toContainText("verified findings, not the exit code, decided this result");
  await expect(detailSentence).not.toContainText("exited zero");
  await detailSentence.scrollIntoViewIfNeeded();
  await shotUnverified(dashboard, shotName + "-exit-code");
  await expect(card.getByRole("status").filter({ hasText: warning })).toBeVisible();
  const group = card.getByRole("group", { name: "Unverified CodeRabbit findings" });
  await expect(group).toContainText("unverified, may be wrong");
  await expect(group).toContainText("Never counted toward the gate");
  await expect(group).toContainText("Synthetic unverified note 1");
  await group.scrollIntoViewIfNeeded();
  await shotUnverified(dashboard, shotName);
  await card.getByRole("button", { name: /Load findings/ }).click();
  await expect(card.locator(".wf-run-command-artifact pre")).toContainText("Synthetic unverified note 1");
  await expect(card.locator(".wf-run-command-artifact pre")).toContainText("unverified, may be wrong");
 });
}

test("verified blocking findings plus unverified findings fail on the verified findings and reach the session", async ({ dashboard, daemon }) => {
 test.setTimeout(240_000);
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, verifiedSeverities: ["major"], unverified: 2 }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await crAttemptAsOperator(dashboard, daemon, r.id))?.output, { timeout: 90_000 }).toMatchObject({ status: "failed", review: { status: "complete", counts: { major: 1 }, unverified: 2 } });
 const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
 // The verdict is what the owning session is asked to act on.
 const verdict = JSON.stringify(attempt.verdict);
 expect(verdict).toContain("Verify all retained CodeRabbit findings and repair valid issues");
 expect(verdict).toContain("read_workflow_command_output");
 expect(verdict).not.toMatch(/unverified|could not verify|Synthetic unverified/i);
  // The packet delivered to the owning session asks for the verified repair and says nothing of unverified findings.
 await expect.poll(async () => (await detail(daemon, r.id)).deliveries.length, { timeout: 60_000 }).toBeGreaterThan(0);
 const delivered = (await detail(daemon, r.id)).deliveries.map(delivery => delivery.payload).join("\n");
 expect(delivered).toContain("Verify all retained CodeRabbit findings and repair valid issues");
 expect(delivered).toContain("Synthetic major verified");
 expect(delivered).not.toMatch(/unverified|could not verify|Synthetic unverified/i);
 // What a session can read back, however it asks: through the MCP tool, with the machine token, or with nothing.
 const artifacts = (attempt.output as { artifacts: Array<{ id: string; kind: string }> }).artifacts;
 const artifactId = (kind: string) => artifacts.find(a => a.kind === kind)!.id;
 for (const who of ["mcp-tool", "machine-token", "bare-client"] as const) {
  const findings = await readRetained(dashboard, daemon, outputUrl(r.id, attempt.id, artifactId("findings")), who);
  expect(findings.status, who).toBe(200);
  expect(findings.body, who).toContain("Synthetic major verified");
  expect(findings.body, who).not.toMatch(/unverified|Synthetic unverified/i);
  const stdout = await readRetained(dashboard, daemon, outputUrl(r.id, attempt.id, artifactId("stdout")), who);
  expect(stdout.status, who).toBe(409);
  expect(stdout.body, who).toContain("available to the operator only");
  expect(stdout.body, who).not.toMatch(/unverified|verify/i);
  const runDetail = await readRetained(dashboard, daemon, "/api/workflow-runs/" + r.id, who);
  expect(runDetail.body, who).toContain("Synthetic major verified");
  expect(runDetail.body, who).not.toMatch(/"unverified":|unverifiedTitles|could not verify any of its|Synthetic unverified note/);
 }
 // The operator's dashboard still reads everything.
 expect((await readRetained(dashboard, daemon, outputUrl(r.id, attempt.id, artifactId("findings")), "operator")).body).toContain("Synthetic unverified note 2");
 expect((await readRetained(dashboard, daemon, outputUrl(r.id, attempt.id, artifactId("stdout")), "operator")).body).toContain("Synthetic unverified note 1");
 expect(JSON.stringify(attempt.verdict)).not.toContain(artifacts.find(a => a.kind === "stdout")!.id);
 await dashboard.setViewportSize({ width: 1280, height: 1000 });
 await dashboard.goto(daemon.baseURL + "/#/runs/" + r.id);
 const main = dashboard.getByRole("main");
 await expect(main).not.toContainText("did not complete");
 const group = main.getByRole("group", { name: "Unverified CodeRabbit findings" });
 await expect(group).toContainText("Synthetic unverified note 2");
 await group.scrollIntoViewIfNeeded();
 await shotUnverified(dashboard, "after-verified-major-plus-unverified");
});

test("an unverified count that disagrees with the events stays incomplete and names that cause", async ({ dashboard, daemon }) => {
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, unverified: 2, unverifiedCount: 3 }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await crAttempt(daemon, r.id) as { state?: string } | undefined)?.state, { timeout: 60_000 }).toBe("error");
 const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
 expect(attempt.verdict).toBeNull();
 expect(attempt.output).toMatchObject({ review: { status: "incomplete", diagnostic: "CodeRabbit reported 3 unverified findings but sent 2" } });
 await expectBothViews(dashboard, daemon, r.id, "CodeRabbit reported 3 unverified findings but sent 2");
 await dashboard.goto(daemon.baseURL + "/#/runs/" + r.id);
 await expect(dashboard.getByRole("main")).toContainText("CodeRabbit reported 3 unverified findings but sent 2");
 await expect(dashboard.getByRole("main")).not.toContainText("did not complete with full fresh coverage");
 await expect(dashboard.getByRole("link", { name: "Settings > Setup" })).toHaveCount(0);
 await shotUnverified(dashboard, "after-count-mismatch");
});

for (const { spelling, extra } of [
 { spelling: "literal", extra: {} },
 // The parser decodes JSON, so an escaped type is the same record; a guard that searches bytes would miss it.
 { spelling: "JSON-escaped", extra: { unverifiedEscapedType: true } },
] as const) test(`a rejected unverified record (${spelling} type) stays incomplete, is inspectable by the operator and unreadable by a session`, async ({ dashboard, daemon }) => {
 test.setTimeout(240_000);
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 // One malformed unverified record (its line range runs backwards) and nothing else unverified.
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, unverified: 1, unverifiedBadRange: true, ...extra }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await crAttempt(daemon, r.id) as { state?: string } | undefined)?.state, { timeout: 60_000 }).toBe("error");
 const attempt = await crAttempt(daemon, r.id);
 expect(attempt.verdict).toBeNull();
 expect(attempt.output).toMatchObject({ review: { status: "incomplete", diagnostic: "Invalid CodeRabbit line range" } });
 // The parser counted nothing as unverified, so the guard cannot lean on a count.
 expect((attempt.output as { review: { unverified?: number } }).review.unverified ?? 0).toBe(0);
 await dashboard.goto(daemon.baseURL + "/#/runs/" + r.id);
 await expect(dashboard.getByRole("main")).toContainText("Invalid CodeRabbit line range");
 const artifacts = (await detail(daemon, r.id)).attempts.find(a => a.id === attempt.id)!.commandArtifacts ?? [];
 const stdoutArtifact = artifacts.find(a => a.kind === "stdout");
 expect(stdoutArtifact, "the stream was retained").toBeTruthy();
 const url = outputUrl(r.id, attempt.id, stdoutArtifact!.id);
 // The operator can inspect the retained record.
 const operator = await readRetained(dashboard, daemon, url, "operator");
 expect(operator.status).toBe(200);
 expect(operator.body).toContain("Synthetic unverified note 1");
 // A session cannot, by any route in.
 for (const who of ["mcp-tool", "machine-token", "bare-client"] as const) {
  const read = await readRetained(dashboard, daemon, url, who);
  expect(read.status, who).toBe(409);
  expect(read.body, who).toContain("available to the operator only");
  expect(read.body, who).not.toMatch(/Synthetic unverified/);
 }
});

test("a completion that counts unverified findings but sent no records is incomplete and its stream is operator-only", async ({ dashboard, daemon }) => {
 test.setTimeout(240_000);
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, unverifiedCountOnly: 3 }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await crAttempt(daemon, r.id) as { state?: string } | undefined)?.state, { timeout: 60_000 }).toBe("error");
 const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
 expect(attempt.output).toMatchObject({ review: { status: "incomplete", diagnostic: "CodeRabbit reported 3 unverified findings but sent 0" } });
 await expectBothViews(dashboard, daemon, r.id, "CodeRabbit reported 3 unverified findings but sent 0");
 const stdoutArtifact = ((await detail(daemon, r.id)).attempts.find(a => a.id === attempt.id)!.commandArtifacts ?? []).find(a => a.kind === "stdout")!;
 const url = outputUrl(r.id, attempt.id, stdoutArtifact.id);
 // The completion's own count is in the stream: the operator can read it, a session cannot, by any route in.
 expect((await readRetained(dashboard, daemon, url, "operator")).body).toContain("unverifiedFindings");
 for (const who of ["mcp-tool", "machine-token", "bare-client"] as const) {
  const read = await readRetained(dashboard, daemon, url, who);
  expect(read.status, who).toBe(409);
  expect(read.body, who).not.toContain("unverifiedFindings");
 }
});

test("a session reads a verified-only review's stdout through the approved-field projection; the operator reads it raw", async ({ dashboard, daemon }) => {
 test.setTimeout(240_000);
 yaml(daemon, "reviews: {auto_review: {enabled: true}}");
 // Nothing unverified at all: every line is a JSON record, so the stream passes the guard and is still raw vendor output.
 writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, verifiedSeverities: ["major"], vendorNoise: true }));
 const r = await start(dashboard, daemon);
 await expect.poll(async () => (await crAttempt(daemon, r.id) as { output?: { status?: string } } | undefined)?.output?.status, { timeout: 90_000 }).toBe("failed");
 const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
 const stdoutArtifact = ((attempt.output as { artifacts: Array<{ id: string; kind: string }> }).artifacts).find(a => a.kind === "stdout")!;
 const url = outputUrl(r.id, attempt.id, stdoutArtifact.id);
 // The dashboard's retained copy is the whole raw stream, vendor prose included.
 const operator = await readRetained(dashboard, daemon, url, "operator");
 expect(operator.status).toBe(200);
 for (const prose of ["Synthetic account data", "Synthetic extra prose", "Synthetic nested prose"]) expect(operator.body).toContain(prose);
 // Every session route gets the projection: the verified finding's own text stays, nothing else the vendor printed.
 for (const who of ["mcp-tool", "machine-token", "bare-client"] as const) {
  const read = await readRetained(dashboard, daemon, url, who);
  expect(read.status, who).toBe(200);
  expect(read.body, who).toContain("Synthetic major verified comment");
  expect(read.body, who).not.toMatch(/Synthetic account data|Synthetic extra prose|Synthetic nested prose|Synthetic vendor message|future_event|review_context|expectedDuration/);
 }
});

// The CLI's exit code does not decide a review that finished with unverified findings: the verified findings do. So
// the same failed verdict can sit beside exit 0, 1 or 2, and the card must say the code that was recorded.
for (const exitCode of [0, 2] as const) {
 test(`a verified major finding fails the review and the card reports the CLI's exit ${exitCode}`, async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  yaml(daemon, "reviews: {auto_review: {enabled: true}}");
  writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ reviewedFiles: true, verifiedSeverities: ["major"], unverified: 2, unverifiedExit: exitCode }));
  const r = await start(dashboard, daemon);
  await expect.poll(async () => (await crAttemptAsOperator(dashboard, daemon, r.id))?.output, { timeout: 90_000 })
   .toMatchObject({ status: "failed", exitCode, review: { status: "complete", counts: { major: 1 }, unverified: 2 } });
  const attempt = (await crAttemptAsOperator(dashboard, daemon, r.id))!;
  // The failed verdict and the packet delivered to the session carry the verified finding and nothing about the unverified ones.
  expect(JSON.stringify(attempt.verdict)).toContain("Verify all retained CodeRabbit findings and repair valid issues");
  expect(JSON.stringify(attempt.verdict)).not.toMatch(/unverified|could not verify|Synthetic unverified/i);
  await expect.poll(async () => (await detail(daemon, r.id)).deliveries.length, { timeout: 60_000 }).toBeGreaterThan(0);
  const delivered = (await detail(daemon, r.id)).deliveries.map(delivery => delivery.payload).join("\n");
  expect(delivered).toContain("Synthetic major verified");
  expect(delivered).not.toMatch(/unverified|could not verify|Synthetic unverified/i);
  // The card reports the exit code that was recorded, in the row and in the detail, and does not say "non-zero".
  await dashboard.goto(daemon.baseURL + "/#/runs/" + r.id);
  const card = dashboard.getByRole("main").locator(".wf-run-check").filter({ hasText: "Command · coderabbit" });
  await expect(card.locator(".workflow-chip").first()).toHaveText("Failed");
  await expect(card).toContainText("exit " + exitCode);
  const sentence = card.locator(".wf-run-check-sentence");
  await expect(sentence).toContainText("exited with code " + exitCode);
  await expect(sentence).toContainText("A verified finding at or above the threshold, not the exit code, failed this review");
  await expect(sentence).not.toContainText("non-zero");
  await sentence.scrollIntoViewIfNeeded();
  await shotUnverified(dashboard, "after-failed-exit-" + exitCode);
 });
}
