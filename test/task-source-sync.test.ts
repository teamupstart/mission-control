import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskSourceInstanceSchema, GithubIssuesConfigSchema, JiraConfigSchema, sameSourceRef } from "../src/shared/task-source.ts";
import type { TaskCandidate, TaskSourceInstance, TaskSourceRef } from "../src/shared/task-source.ts";
import type { TaskManagerStartupDeps } from "../src/server/tasks.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { TASK_SOURCE_SYNC_REVIEW_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { localSourceContent, sourceContent } from "../src/shared/task-source-sync.ts";
import { dependencyInputOf } from "../src/shared/task-dependency.ts";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager, TaskDependencyError } = await import("../src/server/tasks.ts");
const { getTask, listTasks, deleteTask, openDb, countTaskSourceSeen, inTransaction, deleteAppConfig } = await import("../src/server/db.ts");
const { setTaskSourcesConfig } = await import("../src/server/task-sources/config.ts");
const { ingestSweep } = await import("../src/server/task-sources/ingest.ts");
const { refreshSourceTasks, sourceSyncReviews, resolveSourceSync } = await import("../src/server/task-sources/sync.ts");
const { getSourceSync, saveSourceSync } = await import("../src/server/task-sources/sync-store.ts");
const { TASK_SOURCES, readLinkedSource } = await import("../src/server/task-sources/index.ts");
const { sweepOnce } = await import("../src/server/task-sources/sweeper.ts");
const { ghLinkedIssueArgs, candidateFrom } = await import("../src/server/task-sources/github-issues.ts");
const { resolveDispatchModel, setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { resolveTaskWorkflowId } = await import("../src/server/workflows/config.ts");
const { linkedJiraConfig } = await import("../src/server/task-sources/jira.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");

beforeEach(() => {
  for (const task of listTasks()) deleteTask(task.id);
  openDb().exec("DELETE FROM task_source_seen; DELETE FROM task_source_sync;");
  setTaskSourcesConfig({sources:[]});
});
const candidate = (number = 1): TaskCandidate => ({
  ref:{sourceId:"s",externalId:`acme/demo#${number}`,url:`https://github.com/acme/demo/issues/${number}`},
  title:`Original ${number}`, intent:"Original body",repoRoot:"/repo",labels:["upstream"],
});
async function setup(enabled = true) {
  const src = TaskSourceInstanceSchema.parse({id:"s",kind:"github-issues",repoRoot:"/repo",keepUpdated:enabled,
    defaults:{agent:"claude",priority:"med",labels:["triage"]}});
  setTaskSourcesConfig({sources:[src]});
  const registry = new Registry(); const tasks = new TaskManager(registry);
  await ingestSweep(src,{items:[candidate()],error:null},tasks,{resolveRepoRoot:async () => ({ok:true,repoRoot:"/repo"})});
  return {src,registry,tasks,task:listTasks()[0]!};
}
async function refresh(src:TaskSourceInstance,tasks:InstanceType<typeof TaskManager>,items:TaskCandidate[]) {
  return refreshSourceTasks(src,{items,error:null},tasks,{sourceId:src.id,repoRoot:src.repoRoot,signal:new AbortController().signal});
}
test("refresh updates the same task and fixed import defaults, and unchanged sweeps emit nothing", async () => {
  const {src,registry,tasks,task}=await setup();
  const events:unknown[]=[]; registry.subscribe(e=>{if(e.type==="task_upsert")events.push(e);});
  const remote={...candidate(),title:"Remote title",intent:"Remote body"};
  assert.equal((await refresh(src,tasks,[remote])).updated,1);
  assert.equal(listTasks().length,1); assert.equal(getTask(task.id)!.title,remote.title);
  assert.equal(getTask(task.id)!.enabled,false); assert.equal(getTask(task.id)!.priority,"med");
  const changed={...src,defaults:{...src.defaults,priority:"high" as const,labels:["new default"]}};
  setTaskSourcesConfig({sources:[changed]});
  assert.equal((await refresh(changed,tasks,[remote])).unchanged,1);
  assert.equal(events.length,1); assert.deepEqual(getTask(task.id)!.labels,["triage","upstream"]);
});
test("off stays import-only; deleted tasks remain suppressed",async()=>{
  const {src,tasks,task}=await setup(false);
  assert.equal((await refresh(src,tasks,[{...candidate(),title:"Remote"}])).updated,0);
  assert.equal(getTask(task.id)!.title,task.title);
  deleteTask(task.id); assert.equal(getSourceSync(task.id),null); assert.equal(countTaskSourceSeen(src.id),1);
  const report=await ingestSweep(src,{items:[candidate()],error:null},tasks);
  assert.equal(report.filed,0); assert.equal(listTasks().length,0);
});
test("local conflict survives, stale resolutions are refused, and Keep local advances only the baseline",async()=>{
  const {src,tasks,task}=await setup();
  await tasks.update(task.id,{intent:"Local notes"});
  const remote={...candidate(),title:"Remote title",intent:"Remote body",labels:["ready"]};
  assert.equal((await refresh(src,tasks,[remote])).conflicted,1);
  assert.equal(getTask(task.id)!.intent,"Local notes"); assert.deepEqual(getTask(task.id)!.labels,["triage","ready"]);
  const old=sourceSyncReviews([src])[0]!;
  await tasks.update(task.id,{intent:"Newer local notes"});
  assert.equal((await resolveSourceSync(src,task.id,old.version,"source",tasks)).ok,false);
  const review=sourceSyncReviews([src])[0]!;
  assert.ok((await resolveSourceSync(src,task.id,review.version,"local",tasks)).ok);
  assert.equal((await refresh(src,tasks,[remote])).unchanged,1);
  assert.equal(getTask(task.id)!.intent,"Newer local notes");
  const changed={...remote,intent:"Another remote edit"};
  await refresh(src,tasks,[changed]);
  assert.ok((await resolveSourceSync(src,task.id,sourceSyncReviews([src])[0]!.version,"source",tasks)).ok);
  assert.equal(getTask(task.id)!.intent,changed.intent);
});
test("legacy links need adoption and newly pushed links are excluded",async()=>{
  const {src,registry,tasks,task}=await setup();
  openDb().prepare("DELETE FROM task_source_sync WHERE task_id=?").run(task.id);
  await refresh(src,tasks,[candidate()]);
  const review=sourceSyncReviews([src])[0]!; assert.equal(review.adoption,true);
  assert.ok((await resolveSourceSync(src,task.id,review.version,"source",tasks)).ok);
  assert.equal(getSourceSync(task.id)!.origin,"imported");
  const pushed=mkTask({id:"pushed",source:null}); registry.upsertTask(pushed);
  assert.ok(tasks.attachSource(pushed.id,candidate(2).ref).ok);
  assert.equal(getSourceSync(pushed.id)!.origin,"pushed");
  // GitHub can relate, so a pushed task is listed for its dependencies group, with nothing to review yet.
  const listed=sourceSyncReviews([src]).find((r)=>r.taskId===pushed.id)!;
  assert.equal(listed.remote,null); assert.deepEqual(listed.conflicts,[]);
  // A source that cannot relate has no group left for a pushed task.
  const jira=TaskSourceInstanceSchema.parse({id:"s",kind:"jira",repoRoot:"/repo",keepUpdated:true,
    config:{site:"acme.atlassian.net",jql:"project = MC"}});
  assert.equal(sourceSyncReviews([jira]).some((r)=>r.taskId===pushed.id),false);
});
test("linked reads bypass discovery; missing results keep the task and show the error",async(t)=>{
  const {src,tasks,task}=await setup();
  let requested:string[]=[];
  const reader = t.mock.method(TASK_SOURCES["github-issues"],"readLinked",async(_cfg: unknown,refs: TaskSourceRef[])=>{
    requested=refs.map((r:{externalId:string})=>r.externalId);
    return {items:[{...candidate(),title:"Closed issue, edited"}],error:null};
  });
  await refresh(src,tasks,[]); assert.deepEqual(requested,[candidate().ref.externalId]);
  assert.equal(getTask(task.id)!.title,"Closed issue, edited");
  reader.mock.mockImplementation(async()=>({items:[],error:"upstream unavailable"}));
  assert.equal((await refresh(src,tasks,[])).skipped,1);
  assert.equal(getTask(task.id)!.title,"Closed issue, edited");
  assert.equal(sourceSyncReviews([src])[0]!.error,"upstream unavailable");
});
test("an in-flight pause, local edit, or dispatch cannot overwrite newer state",async(t)=>{
  const {src,registry,tasks,task}=await setup();
  const reader = t.mock.method(TASK_SOURCES["github-issues"],"readLinked",async()=>{
    await tasks.update(task.id,{intent:"Changed during read"});
    return {items:[{...candidate(),intent:"Remote"}],error:null};
  });
  assert.equal((await refresh(src,tasks,[])).skipped,1); assert.equal(getTask(task.id)!.intent,"Changed during read");
  reader.mock.mockImplementation(async()=>{
    setTaskSourcesConfig({sources:[{...src,keepUpdated:false}]});
    return {items:[{...candidate(),intent:"Remote"}],error:null};
  });
  await refresh(src,tasks,[]); assert.equal(getTask(task.id)!.intent,"Changed during read");
  setTaskSourcesConfig({sources:[src]});
  reader.mock.mockImplementation(async()=>{
    registry.upsertTask({...getTask(task.id)!,status:"running",dispatchedAt:Date.now()});
    return {items:[{...candidate(),intent:"Remote"}],error:null};
  });
  assert.equal((await refresh(src,tasks,[])).skipped,1); assert.equal(getTask(task.id)!.intent,"Changed during read");
});
test("a per-item linked-read error preserves that task while valid siblings update", async (t) => {
  const { src, tasks, task } = await setup();
  await ingestSweep(src, { items: [candidate(2)], error: null }, tasks,
    { resolveRepoRoot: async () => ({ ok: true, repoRoot: "/repo" }) });
  const sibling = listTasks().find((item) => item.source?.externalId === candidate(2).ref.externalId)!;
  t.mock.method(TASK_SOURCES["github-issues"], "readLinked", async () => ({
    items: [{ ...candidate(2), title: "Refreshed sibling" }], error: null,
    itemErrors: { [candidate().ref.externalId]: "The linked item belongs to another Jira site." },
  }));
  const result = await refresh(src, tasks, []);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 1);
  assert.equal(getTask(task.id)!.title, task.title);
  assert.equal(getTask(sibling.id)!.title, "Refreshed sibling");
  assert.equal(sourceSyncReviews([src]).find((review) => review.taskId === task.id)!.error,
    "The linked item belongs to another Jira site.");
  assert.equal(sourceSyncReviews([src]).find((review) => review.taskId === sibling.id)!.error, null);
});
test("GitHub linked failures never persist command output or parser details in reviews or the API", async (t) => {
  const { src, registry, tasks, task } = await setup();
  const dir = tempDir("mission-linked-gh-");
  const bin = join(dir, "gh");
  const before = process.env.MISSION_GH_BIN;
  const secret = "fake-token-should-not-be-persisted /private/operator/path account@example.test";
  process.env.MISSION_GH_BIN = bin;
  const localSource = { ...src, repoRoot: dir };
  setTaskSourcesConfig({ sources: [localSource] });
  try {
    const { buildApp } = await import("../src/server/routes.ts");
    const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
    for (const [stream, code] of [["stderr", 1], ["stdout", 0]] as const) {
      writeFileSync(bin, `#!/usr/bin/env node\nprocess.${stream}.write(${JSON.stringify(secret)}); process.exitCode = ${code};\n`);
      chmodSync(bin, 0o755);
      assert.equal((await refresh(localSource, tasks, [])).skipped, 1);
      const record = getSourceSync(task.id)!;
      assert.equal(record.error, code === 1
        ? "The linked GitHub issue could not be read. Check access and authentication, then sweep again."
        : "The linked GitHub issue returned unreadable content.");
      assert.ok(!JSON.stringify(record).includes(secret));
      const response = await app.request("/api/task-sources/config", { headers: { host: "127.0.0.1:7317" } });
      const body = await response.text();
      for (const fragment of secret.split(" ")) assert.ok(!body.includes(fragment), fragment);
    }
    t.mock.method(TASK_SOURCES["github-issues"], "readLinked", async () => { throw new Error(secret); });
    assert.equal((await refresh(localSource, tasks, [])).skipped, 1);
    assert.equal(getSourceSync(task.id)!.error,
      "The linked source items could not be read. Check the source settings and sweep again.");
    const response = await app.request("/api/task-sources/config", { headers: { host: "127.0.0.1:7317" } });
    assert.ok(!(await response.text()).includes(secret));
  } finally {
    if (before === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
test("the sweep entry point rejects overlap during a linked refresh even within one millisecond", async (t) => {
  const { src, tasks, task } = await setup();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  t.mock.method(TASK_SOURCES["github-issues"], "sweep", async () => ({ items: [], error: null }));
  const reader = t.mock.method(TASK_SOURCES["github-issues"], "readLinked", async () => {
    entered();
    await gate;
    return { items: [{ ...candidate(), title: "Refreshed" }], error: null };
  });
  const first = sweepOnce(src, tasks);
  try {
    await started;
    const attempt = getSourceSync(task.id);
    const second = await sweepOnce(src, tasks);
    assert.equal(second.error, "a sweep of this source is already running");
    assert.equal(reader.mock.callCount(), 1);
    assert.deepEqual(getSourceSync(task.id), attempt);
    release();
    assert.equal((await first).sync?.updated, 1);
    assert.equal(getTask(task.id)!.title, "Refreshed");
  } finally {
    release();
    await first;
  }
});
test("duplicate live identities and a changed upstream site never pick an arbitrary target",async()=>{
  const {src,registry,tasks,task}=await setup();
  registry.upsertTask({...task,id:"duplicate"});
  assert.equal((await refresh(src,tasks,[{...candidate(),title:"Remote"}])).skipped,2);
  assert.equal(getTask(task.id)!.title,task.title);
  deleteTask("duplicate");
  await refresh(src,tasks,[{...candidate(),ref:{...candidate().ref,url:"https://other.test/item"},title:"Wrong site"}]);
  assert.match(sourceSyncReviews([src])[0]!.error!,/different issue link/);
});
test("attempts rotate fairly even when the first batch times out",async(t)=>{
  const {src,registry,tasks,task}=await setup();
  for(let i=2;i<=27;i++) {
    const c=candidate(i);registry.upsertTask({...task,id:`item-${i}`,source:c.ref,createdAt:i});
  }
  const requested:string[][]=[];
  const controller=new AbortController();
  t.mock.method(TASK_SOURCES["github-issues"],"readLinked",async(_cfg: unknown,refs: TaskSourceRef[])=>{
    requested.push(refs.map((r:{externalId:string})=>r.externalId)); controller.abort();
    return {items:[],error:"timeout"};
  });
  await refreshSourceTasks(src,{items:[],error:null},tasks,{sourceId:"s",repoRoot:"/repo",signal:controller.signal});
  await refresh(src,tasks,[]);
  assert.equal(requested[0]!.length,25);
  assert.ok(requested[1]!.some(id=>!requested[0]!.includes(id)),"later tasks must get a turn");
});
test("task and baseline changes roll back together before any event is published",async()=>{
  const {src,registry,tasks,task}=await setup(); const before=getSourceSync(task.id)!;
  const events:unknown[]=[];registry.subscribe(e=>{if(e.type==="task_upsert")events.push(e);});
  await assert.rejects(tasks.applySourceContent(task.id,task.source!,sourceContent(task),{...sourceContent(task),title:"After"},()=>{
    saveSourceSync(task.id,src.id,{...before,baseline:{...before.baseline!,title:"After"}}); throw new Error("rollback");
  },()=>true),/rollback/);
  assert.deepEqual(getSourceSync(task.id),before); assert.equal(getTask(task.id)!.title,task.title); assert.equal(events.length,0);
  assert.throws(()=>inTransaction(()=>{deleteTask(task.id);throw new Error("keep");}),/keep/);
  assert.ok(getSourceSync(task.id));
});
test("linked-refresh registry accepts 25 identities and rejects 26 without calling the provider", async (t) => {
  const src = TaskSourceInstanceSchema.parse({ id: "s", kind: "github-issues", repoRoot: "/repo" });
  const items = Array.from({ length: 25 }, (_, index) => candidate(index + 1));
  const refs = items.map((item) => item.ref);
  const ctx = { sourceId: src.id, repoRoot: src.repoRoot, signal: new AbortController().signal };
  const result = { items, error: null };
  const provider = t.mock.method(TASK_SOURCES["github-issues"], "readLinked", async () => result);

  assert.deepEqual(await readLinkedSource(src, refs, ctx), result);
  assert.equal(provider.mock.callCount(), 1);
  assert.deepEqual(provider.mock.calls[0]!.arguments, [src.config, refs, ctx]);

  assert.deepEqual(await readLinkedSource(src, [...refs, candidate(26).ref], ctx), {
    items: [],
    error: "a linked refresh may read at most 25 items",
  });
  assert.equal(provider.mock.callCount(), 1, "the rejected request must not invoke the provider");
});

test("provider identity readers build bounded explicit requests",()=>{
  const args=ghLinkedIssueArgs(candidate().ref);
  assert.deepEqual(args.slice(0,3),["issue","view",candidate().ref.url]);
  assert.ok(!args.includes("--state"));
  const cfg=JiraConfigSchema.parse({site:"acme.atlassian.net",jql:"status = Open"});
  const linked=linkedJiraConfig(cfg,[{sourceId:"s",externalId:"MC-1",url:"https://acme.atlassian.net/browse/MC-1"}]);
  assert.equal(linked.jql,'key in ("MC-1")');
  assert.throws(()=>linkedJiraConfig(cfg,[{sourceId:"s",externalId:"MC-1",url:"https://another.atlassian.net/browse/MC-1"}]),/another Jira site/);
  assert.ok(GithubIssuesConfigSchema.parse({}));
});

test("review HTTP route validates the request, source ownership and stale revisions",async()=>{
  const {src,registry,tasks,task}=await setup();
  const { buildApp } = await import("../src/server/routes.ts");
  const app=buildApp({registry,tasks,reviews:{} as never,queues:{} as never});
  const request=(sourceId:string,body:unknown)=>app.request(`/api/task-sources/${sourceId}/sync/${task.id}/resolve`,{
    method:"POST",headers:{host:"127.0.0.1:7317","content-type":"application/json"},body:JSON.stringify(body),
  });
  assert.equal((await request(src.id,{choice:"bad"})).status,400);
  assert.equal((await request("missing",{choice:"source",version:"v"})).status,404);
  await tasks.update(task.id,{intent:"Local"}); await refresh(src,tasks,[{...candidate(),intent:"Remote"}]);
  const review=sourceSyncReviews([src])[0]!;
  assert.equal((await request(src.id,{choice:"source",version:"stale"})).status,409);
  const res=await request(src.id,{choice:"source",version:review.version});
  assert.equal(res.status,200); assert.equal(getTask(task.id)!.intent,"Remote");
});

test("bulk sync endpoint rejects unknown sources, invalid batches and oversized bodies without resolving reviews", async (t) => {
  const { src, registry, tasks, task } = await setup();
  t.after(() => tasks.stop());
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const flag = { kind: "flag", id: TASK_SOURCE_SYNC_REVIEW_FLAG_ID } as const;
  assert.ok(applyFeatureFlagIntent({ ...flag, enabled: true }).ok);
  t.after(() => { applyFeatureFlagIntent({ ...flag, enabled: false }); });
  const { buildApp } = await import("../src/server/routes.ts");
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });

  await tasks.update(task.id, { intent: "Local notes" });
  assert.equal((await refresh(src, tasks, [{ ...candidate(), intent: "Remote update" }])).conflicted, 1);
  const [review] = sourceSyncReviews([src]);
  assert.ok(review?.remote);
  const target = { taskId: task.id, version: review.version };
  const valid = JSON.stringify({ choice: "source", reviews: [target] });
  const before = getSourceSync(task.id);

  for (const [sourceId, body, status, error] of [
    ["missing", valid, 404, /no such task source/],
    [src.id, JSON.stringify({ choice: "source", reviews: [target, target] }), 400, /Select each task at most once/],
    [src.id, valid.padEnd(128 * 1024 + 1, " "), 413, /Too many sync reviews in one request/],
  ] as const) {
    const response = await app.request(`/api/task-sources/${sourceId}/sync/resolve`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, status);
    assert.match((await response.json()).error, error);
    assert.equal(getTask(task.id)!.intent, "Local notes");
    assert.deepEqual(getSourceSync(task.id), before);
  }
});

test("recorded execution excludes a task even after reschedule clears dispatchedAt",async()=>{
  const {src,tasks,task}=await setup();
  openDb().prepare(`INSERT INTO historical_task_work_episode_bindings
    (task_id,episode_id,session_id,agent_session_id,bound_at,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(task.id,"ep","session","agent",1,1);
  assert.equal(sourceSyncReviews([src]).length,0);
  assert.equal((await refresh(src,tasks,[{...candidate(),title:"Remote"}])).updated,0);
  assert.equal((await tasks.applySourceContent(task.id,task.source!,sourceContent(task),
    {...sourceContent(task),title:"Remote"},()=>{},()=>true)).ok,false);
});

// The dependencies group: upstream blocking links follow into the linked task's edges.
const blockedBy=(...ns:number[])=>ns.map((n)=>candidate(n).ref);
async function setupRelated(){
  const {src,registry,tasks}=await setup();
  await ingestSweep(src,{items:[candidate(2),candidate(3)],error:null},tasks,{resolveRepoRoot:async()=>({ok:true,repoRoot:"/repo"})});
  const byRef=(n:number)=>listTasks().find((t)=>t.source?.externalId===`acme/demo#${n}`)!;
  return {src,registry,tasks,task:byRef(1),byRef};
}
const synced=(taskId:string)=>getTask(taskId)!.dependencies.map((d)=>d.type==="task"?`task:${d.taskId}`
  :d.type==="source"?`source:${d.externalId}`:d.type).sort();
test("upstream blocker changes update edges: linked items as task edges, others as source edges",async()=>{
  const {src,registry,tasks,task,byRef}=await setupRelated();
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2,9)}])).updated,1);
  assert.deepEqual(synced(task.id),[`source:acme/demo#9`,`task:${byRef(2).id}`]);
  assert.deepEqual(getSourceSync(task.id)!.baseline!.blockedBy!.map((b)=>b.externalId),["acme/demo#2","acme/demo#9"]);
  // An operator's own edge is outside the group and survives the upstream removing everything.
  const own=mkTask({id:"own",status:"backlog",source:null}); registry.upsertTask(own);
  await tasks.update(task.id,{dependencies:[...getTask(task.id)!.dependencies.map(dependencyInputOf),{type:"task",taskId:own.id}]});
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:[]}])).updated,1);
  assert.deepEqual(synced(task.id),[`task:${own.id}`]);
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:[]}])).unchanged,1);
});
test("a local dependency edit is kept, and a concurrent upstream change is a reviewable conflict",async()=>{
  const {src,tasks,task,byRef}=await setupRelated();
  await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)}]);
  await tasks.update(task.id,{dependencies:[{type:"task",taskId:byRef(3).id}]});
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)}])).unchanged,1);
  assert.deepEqual(synced(task.id),[`task:${byRef(3).id}`]);
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2,9)}])).conflicted,1);
  assert.deepEqual(synced(task.id),[`task:${byRef(3).id}`]);
  const review=sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!;
  assert.deepEqual(review.conflicts,["dependencies"]);
  assert.deepEqual(review.local.blockedBy!.map((b)=>b.externalId),["acme/demo#3"]);
  assert.deepEqual(review.remote!.blockedBy!.map((b)=>b.externalId),["acme/demo#2","acme/demo#9"]);
  assert.ok((await resolveSourceSync(src,task.id,review.version,"source",tasks)).ok);
  assert.deepEqual(synced(task.id),[`source:acme/demo#9`,`task:${byRef(2).id}`]);
});
test("pushed tasks follow upstream blockers but never take its other content",async()=>{
  const {src,registry,tasks,byRef}=await setupRelated();
  const pushed=mkTask({id:"pushed",source:null,title:"Written here"}); registry.upsertTask(pushed);
  assert.ok(tasks.attachSource(pushed.id,candidate(7).ref).ok);
  const remote=(...ns:number[])=>({...candidate(7),title:"Renamed upstream",blockedBy:blockedBy(...ns)});
  // No baseline yet: agreeing on "none" becomes the baseline; later upstream changes apply.
  await refresh(src,tasks,[remote()]);
  assert.deepEqual(getSourceSync(pushed.id)!.baseline!.blockedBy,[]);
  assert.equal(getSourceSync(pushed.id)!.origin,"pushed");
  await refresh(src,tasks,[remote(3)]);
  assert.deepEqual(synced(pushed.id),[`task:${byRef(3).id}`]); assert.equal(getTask(pushed.id)!.title,"Written here");
  assert.equal(getSourceSync(pushed.id)!.origin,"pushed");
});
test("a pushed task with local blockers and no baseline is flagged for review, never auto-applied",async()=>{
  const {src,registry,tasks,byRef}=await setupRelated();
  const pushed=mkTask({id:"pushed",source:null}); registry.upsertTask(pushed);
  assert.ok(tasks.attachSource(pushed.id,candidate(7).ref).ok);
  await tasks.update(pushed.id,{dependencies:[{type:"task",taskId:byRef(3).id}]});
  assert.equal((await refresh(src,tasks,[{...candidate(7),blockedBy:[]}])).conflicted,1);
  assert.deepEqual(synced(pushed.id),[`task:${byRef(3).id}`]);
  const review=sourceSyncReviews([src]).find((r)=>r.taskId===pushed.id)!;
  assert.deepEqual(review.conflicts,["dependencies"]);
  assert.ok((await resolveSourceSync(src,pushed.id,review.version,"local",tasks)).ok);
  assert.equal(getSourceSync(pushed.id)!.origin,"pushed");
  assert.equal((await refresh(src,tasks,[{...candidate(7),blockedBy:[]}])).unchanged,1);
});
// A push records the blocking links the source confirmed as the dependencies baseline.
async function setupPushed(local:number[],written:number[]){
  const {src,registry,tasks,byRef}=await setupRelated();
  const pushed=mkTask({id:"pushed",source:null,title:"Written here"}); registry.upsertTask(pushed);
  await tasks.update(pushed.id,{dependencies:local.map((n)=>({type:"task" as const,taskId:byRef(n).id}))});
  assert.ok(tasks.attachSource(pushed.id,candidate(7).ref,inTransaction,blockedBy(...written)).ok);
  const remote=(...ns:number[])=>({...candidate(7),title:"Renamed upstream",blockedBy:blockedBy(...ns)});
  return {src,tasks,byRef,pushed,remote};
}
test("after a push that wrote no blockers, an upstream-added or upstream-removed blocker merges without review",async()=>{
  const {src,tasks,byRef,pushed,remote}=await setupPushed([],[]);
  assert.deepEqual(getSourceSync(pushed.id)!.baseline!.blockedBy,[]);
  assert.equal((await refresh(src,tasks,[remote(3)])).updated,1);
  assert.deepEqual(synced(pushed.id),[`task:${byRef(3).id}`]);
  assert.equal(getSourceSync(pushed.id)!.pending,null);
  assert.equal((await refresh(src,tasks,[remote()])).updated,1);
  assert.deepEqual(synced(pushed.id),[]);
  assert.equal(sourceSyncReviews([src]).find((r)=>r.taskId===pushed.id)!.conflicts.length,0);
  assert.equal(getTask(pushed.id)!.title,"Written here");
});
test("after a push, a local blocker that never went out is not read as removed upstream",async()=>{
  // #3 is a local blocker this source holds an item for, but the push wrote no links.
  const {src,tasks,byRef,pushed,remote}=await setupPushed([3],[]);
  assert.equal((await refresh(src,tasks,[remote()])).unchanged,1);
  assert.deepEqual(synced(pushed.id),[`task:${byRef(3).id}`]);
  assert.equal(getSourceSync(pushed.id)!.pending,null);
  // Upstream adding a different one collides with the local-only edit: reviewed, never applied.
  assert.equal((await refresh(src,tasks,[remote(2)])).conflicted,1);
  assert.deepEqual(synced(pushed.id),[`task:${byRef(3).id}`]);
});
test("a synced edge that would close a cycle is refused whole and reported",async()=>{
  const {src,tasks,task,byRef}=await setupRelated();
  await tasks.update(byRef(2).id,{dependencies:[{type:"task",taskId:task.id}]});
  const remote={...candidate(),title:"Also renamed",blockedBy:blockedBy(2)};
  assert.equal((await refresh(src,tasks,[remote,candidate(2),candidate(3)])).skipped,1);
  assert.deepEqual(getTask(task.id)!.dependencies,[]); assert.equal(getTask(task.id)!.title,"Original 1");
  assert.match(sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.error!,/dependency cycle/);
  // The refused pass must not advance the baseline, or the brief it never wrote is lost.
  assert.equal(getSourceSync(task.id)!.baseline!.title,"Original 1");
  assert.deepEqual(getSourceSync(task.id)!.baseline!.blockedBy,[]);
  // The same unchanged upstream is still refused while the cycle stands...
  assert.equal((await refresh(src,tasks,[remote,candidate(2),candidate(3)])).skipped,1);
  assert.equal(getTask(task.id)!.title,"Original 1");
  // ...and once it is gone, the held brief and dependencies both arrive.
  await tasks.update(byRef(2).id,{dependencies:[]});
  assert.equal((await refresh(src,tasks,[remote,candidate(2),candidate(3)])).updated,1);
  assert.equal(getTask(task.id)!.title,"Also renamed");
  assert.deepEqual(synced(task.id),[`task:${byRef(2).id}`]);
  assert.equal(sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.error,null);
});
test("a synced edge refused for another reason is reported with that reason, not as a cycle",async()=>{
  const {src,tasks,task}=await setupRelated();
  Object.assign(tasks,{resolveDependencies:()=>{throw new TaskDependencyError("dependency is no longer available");}});
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)},candidate(2),candidate(3)])).skipped,1);
  const error=sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.error!;
  assert.match(error,/dependency is no longer available/); assert.doesNotMatch(error,/cycle/);
  assert.deepEqual(getTask(task.id)!.dependencies,[]);
});
test("a synced source edge to a failed blocker that waits on this task is refused as a cycle",async()=>{
  const {src,registry,tasks,task,byRef}=await setupRelated();
  await tasks.update(byRef(2).id,{dependencies:[{type:"task",taskId:task.id}]});
  registry.upsertTask({...getTask(byRef(2).id)!,status:"failed"});
  assert.equal(tasks.acceptsNewTaskEdgeTo(byRef(2).id),false);
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)},candidate(2),candidate(3)])).skipped,1);
  assert.deepEqual(getTask(task.id)!.dependencies,[]);
  assert.match(sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.error!,/dependency cycle/);
  assert.deepEqual(getSourceSync(task.id)!.baseline!.blockedBy,[]);
});
test("a synced edge past the dependency limit is refused whole and reported",async()=>{
  const {src,registry,tasks,task}=await setupRelated();
  const own=Array.from({length:50},(_,i)=>mkTask({id:`own-${i}`,status:"backlog",source:null}));
  for(const t of own) registry.upsertTask(t);
  assert.ok((await tasks.update(task.id,{dependencies:own.map((t)=>({type:"task" as const,taskId:t.id}))})).ok);
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(9)},candidate(2),candidate(3)])).skipped,1);
  assert.match(sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.error!,/more than 50 dependencies/);
  assert.equal(getTask(task.id)!.dependencies.length,50);
});
test("a finished blocker the registry evicted still stands for its source item",async()=>{
  const {src,registry,tasks,task,byRef}=await setupRelated();
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)}])).updated,1);
  const blocker=byRef(2);
  registry.upsertTask({...getTask(blocker.id)!,status:"done"});
  for(let i=0;i<51;i++) registry.upsertTask(mkTask({id:`finished-${i}`,status:"done",source:null,updatedAt:Date.now()+1000+i}));
  assert.equal(registry.getTask(blocker.id),undefined); assert.ok(getTask(blocker.id));
  // Read through the live registry alone, the evicted edge looked like a local removal and
  // this upstream addition became a conflict whose review could never be applied.
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2,3)}])).updated,1);
  assert.deepEqual(synced(task.id),[`task:${blocker.id}`,`task:${byRef(3).id}`].sort());
  assert.deepEqual(sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!.local.blockedBy!.map((b)=>b.externalId),
    ["acme/demo#2","acme/demo#3"]);
});
test("a refresh read without the relation fields keeps the task's dependencies and parent",async()=>{
  const {src,tasks,task,byRef}=await setupRelated();
  const parent=candidate(9).ref;
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2),parent},candidate(2),candidate(3)])).updated,1);
  assert.equal((await refresh(src,tasks,[{...candidate(),title:"Renamed upstream",relationsUnknown:true},candidate(2),candidate(3)])).updated,1);
  assert.equal(getTask(task.id)!.title,"Renamed upstream");
  assert.deepEqual(synced(task.id),[`task:${byRef(2).id}`]);
  assert.ok(sameSourceRef(getTask(task.id)!.sourceParent,parent));
  assert.deepEqual(getSourceSync(task.id)!.baseline!.blockedBy!.map((b)=>b.externalId),["acme/demo#2"]);
});
test("Use source on a dependencies conflict that would close a cycle is refused and changes nothing",async()=>{
  const {src,tasks,task,byRef}=await setupRelated();
  await tasks.update(task.id,{dependencies:[{type:"task",taskId:byRef(3).id}]});
  assert.equal((await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2)},candidate(2),candidate(3)])).conflicted,1);
  const review=sourceSyncReviews([src]).find((r)=>r.taskId===task.id)!;
  assert.deepEqual(review.conflicts,["dependencies"]);
  // The source's blocker now depends on this task, so taking the source side closes a cycle.
  await tasks.update(byRef(2).id,{dependencies:[{type:"task",taskId:task.id}]});
  const before=getSourceSync(task.id);
  const resolved=await resolveSourceSync(src,task.id,review.version,"source",tasks);
  assert.equal(resolved.ok,false); assert.match(resolved.error!,/dependency cycle/);
  assert.deepEqual(synced(task.id),[`task:${byRef(3).id}`]);
  assert.deepEqual(getSourceSync(task.id),before);
});
test("a blocker whose linked task cannot take a new task edge becomes a source edge",async()=>{
  const {src,registry,tasks,task,byRef}=await setupRelated();
  // Out of the backlog with no live session: `acceptsNewTaskEdgeTo` refuses it.
  registry.upsertTask({...byRef(2),status:"done"});
  assert.equal(tasks.acceptsNewTaskEdgeTo(byRef(2).id),false);
  await refresh(src,tasks,[{...candidate(),blockedBy:blockedBy(2,3)}]);
  assert.deepEqual(synced(task.id),[`source:acme/demo#2`,`task:${byRef(3).id}`]);
});

// The parent: source-owned display data, outside every merge group, and never an edge.
const parentOf=(n:number):TaskSourceRef=>candidate(n).ref;
test("ingest records a swept sub-issue's parent and creates no edge for it",async()=>{
  const src=TaskSourceInstanceSchema.parse({id:"s",kind:"github-issues",repoRoot:"/repo",keepUpdated:true,
    defaults:{agent:"claude",priority:"med",labels:[]}});
  setTaskSourcesConfig({sources:[src]});
  const tasks=new TaskManager(new Registry());
  // The parent is itself a backlog task here, which is exactly when an edge would be tempting.
  await ingestSweep(src,{items:[candidate(4),{...candidate(5),parent:parentOf(4)}],error:null},tasks,
    {resolveRepoRoot:async()=>({ok:true,repoRoot:"/repo"})});
  const child=listTasks().find((t)=>t.source?.externalId==="acme/demo#5")!;
  assert.deepEqual(child.sourceParent,parentOf(4));
  assert.deepEqual(child.dependencies,[]);
  assert.equal(listTasks().find((t)=>t.source?.externalId==="acme/demo#4")!.sourceParent,null);
});
test("refresh overwrites the parent without review, adds no edge, and freezes once started",async()=>{
  const {src,tasks,task,byRef}=await setupRelated();
  assert.equal(getTask(task.id)!.sourceParent,null);
  assert.equal((await refresh(src,tasks,[{...candidate(),parent:parentOf(2)}])).updated,1);
  assert.deepEqual(getTask(task.id)!.sourceParent,parentOf(2));
  // The same parent again, even with its keys in another order, is unchanged: no rewrite.
  const {url,externalId,sourceId}=parentOf(2); const before=getTask(task.id)!.updatedAt;
  assert.equal((await refresh(src,tasks,[{...candidate(),parent:{url,externalId,sourceId}}])).unchanged,1);
  assert.equal(getTask(task.id)!.updatedAt,before);
  assert.deepEqual(synced(task.id),[]);
  assert.equal(getSourceSync(task.id)!.pending,null); assert.deepEqual(getSourceSync(task.id)!.conflicts,[]);
  // A local edit conflicting with upstream content does not hold the parent back.
  await tasks.update(task.id,{title:"Local title"});
  await refresh(src,tasks,[{...candidate(),title:"Remote title",parent:parentOf(3)}]);
  assert.deepEqual(getTask(task.id)!.sourceParent,parentOf(3));
  assert.deepEqual(synced(task.id),[]); assert.ok(byRef(3));
  // Removed upstream: cleared.
  await refresh(src,tasks,[{...candidate(),title:"Remote title"}]);
  assert.equal(getTask(task.id)!.sourceParent,null);
  // Started: frozen like every other refreshed field.
  openDb().prepare(`INSERT INTO historical_task_work_episode_bindings
    (task_id,episode_id,session_id,agent_session_id,bound_at,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(task.id,"ep-parent","session","agent",1,1);
  await refresh(src,tasks,[{...candidate(),title:"Remote title",parent:parentOf(2)}]);
  assert.equal(getTask(task.id)!.sourceParent,null);
});
test("sameSourceRef compares field by field: an absent url equals a null one, and a missing ref only another",()=>{
  const ref={sourceId:"s",externalId:"acme/demo#2",url:null};
  const noUrl={externalId:"acme/demo#2",sourceId:"s"} as unknown as TaskSourceRef;
  assert.equal(sameSourceRef(noUrl,ref),true);
  assert.equal(sameSourceRef(null,undefined),true);
  assert.equal(sameSourceRef(null,ref),false);
  assert.equal(sameSourceRef(ref,undefined),false);
  assert.equal(sameSourceRef(parentOf(2),{...parentOf(2),url:"https://github.com/acme/demo/issues/99"}),false);
  assert.equal(sameSourceRef(parentOf(2),{...parentOf(2),externalId:"acme/demo#3"}),false);
});
test("a stored parent with a null url is unchanged when the source reports it with no url",async()=>{
  const {src,tasks,task}=await setup();
  const stored={sourceId:"s",externalId:"acme/demo#2",url:null};
  assert.equal((await refresh(src,tasks,[{...candidate(),parent:stored}])).updated,1);
  assert.deepEqual(getTask(task.id)!.sourceParent,stored);
  const before=getTask(task.id)!.updatedAt;
  const noUrl={sourceId:"s",externalId:"acme/demo#2"} as unknown as TaskSourceRef;
  assert.equal((await refresh(src,tasks,[{...candidate(),parent:noUrl}])).unchanged,1);
  assert.equal(getTask(task.id)!.updatedAt,before);
});

function githubIssue(src: TaskSourceInstance, number: number, names: string[]) {
  return candidateFrom({
    number, title: `Issue ${number}`, body: "Remote details", url: candidate(number).ref.url,
    labels: names.map(name => ({ name })),
  }, GithubIssuesConfigSchema.parse(src.config), {
    sourceId: src.id, repoRoot: src.repoRoot, signal: new AbortController().signal,
  })!;
}

async function importGitHubIssues(
  source: Partial<TaskSourceInstance> = {},
  labels: string[][] = [[]],
  missionTools: TaskManagerStartupDeps["missionTools"] = async () => ({ available: true, reason: null }),
) {
  const src = TaskSourceInstanceSchema.parse({
    id: "s", kind: "github-issues", repoRoot: "/repo", keepUpdated: true,
    config: { copyLabels: false }, ...source,
  });
  setTaskSourcesConfig({ sources: [src] });
  const registry = new Registry();
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, { missionTools });
  const items = labels.map((names, index) => githubIssue(src, index + 1, names));
  const result = await ingestSweep(src, { items, error: null }, tasks, {
    resolveRepoRoot: async () => ({ ok: true, repoRoot: "/repo" }),
  });
  assert.equal(result.filed, items.length, JSON.stringify(result.refused));
  const imported = items.map(item => tasks.list().find(task => task.source?.externalId === item.ref.externalId)!);
  return { src, tasks, registry, imported };
}

test("GitHub classification follows labels, kind defaults and the captured source fallback without recreating tasks", async (t) => {
  setHarnessesConfig({ kindDefaults: { bugfix: { agent: "codex", model: "gpt-5.4" } } });
  t.after(() => setHarnessesConfig({ kindDefaults: { bugfix: { agent: null, model: null } } }));
  const defaults = TaskSourceInstanceSchema.parse({ id: "s", kind: "github-issues", repoRoot: "/repo",
    defaults: { kind: "document", labels: ["triage"] } }).defaults;
  const { src, tasks, imported: [bug, plain] } = await importGitHubIssues({ defaults }, [["BUG"], []]);
  assert.equal(bug!.kind, "bugfix");
  assert.equal(bug!.agent, "codex");
  assert.equal(bug!.workflowId, resolveTaskWorkflowId(undefined, "bugfix"));
  assert.equal(bug!.model, null);
  assert.equal(resolveDispatchModel(bug!.agent, bug!.model, null, bug!.kind), "gpt-5.4");
  assert.deepEqual(bug!.labels, ["triage"]);
  assert.equal(plain!.kind, "document");

  const changed = { ...src, defaults: { ...src.defaults, kind: "ship" as const } };
  setTaskSourcesConfig({ sources: [changed] });
  const switched = [githubIssue(changed, 1, []), githubIssue(changed, 2, ["bug"])];
  assert.equal((await ingestSweep(changed, { items: switched, error: null }, tasks)).alreadySeen, 2);
  assert.equal((await refresh(changed, tasks, switched)).updated, 2);
  assert.equal(getTask(bug!.id)!.kind, "document");
  assert.equal(getTask(bug!.id)!.workflowId, resolveTaskWorkflowId(undefined, "document"));
  const promoted = getTask(plain!.id)!;
  assert.equal(promoted.kind, "bugfix");
  assert.equal(promoted.workflowId, bug!.workflowId);
  assert.equal(promoted.agent, "codex");
  assert.equal(resolveDispatchModel(promoted.agent, promoted.model, null, promoted.kind), "gpt-5.4");
  assert.equal(promoted.backlogRank, plain!.backlogRank);
  assert.equal(listTasks().length, 2);
  assert.equal((await refresh(changed, tasks, switched)).unchanged, 2);
});

test("reordering rules and removing the winning label automatically refresh the same GitHub task", async () => {
  const labels = ["bug", "documentation"];
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [labels]);
  assert.equal(task!.kind, "bugfix");
  const config = GithubIssuesConfigSchema.parse(src.config);
  const reordered = {
    ...src, config: { ...config, kindMapping: { ...config.kindMapping, rules: [...config.kindMapping.rules].reverse() } },
  };
  setTaskSourcesConfig({ sources: [reordered] });
  assert.deepEqual(await refresh(reordered, tasks, [githubIssue(reordered, 1, labels)]),
    { updated: 1, unchanged: 0, conflicted: 0, skipped: 0 });
  assert.equal(getTask(task!.id)!.kind, "document");
  assert.equal(getSourceSync(task!.id)!.baseline!.kind, "document");

  assert.deepEqual(await refresh(reordered, tasks, [githubIssue(reordered, 1, ["bug"])]),
    { updated: 1, unchanged: 0, conflicted: 0, skipped: 0 });
  assert.equal(getTask(task!.id)!.kind, "bugfix");
  assert.equal(getSourceSync(task!.id)!.baseline!.kind, "bugfix");
  assert.deepEqual(listTasks().map(item => item.id), [task!.id]);
});

test("kind refresh protects local pins, reports conflicts, and invalidates reviews after rule edits", async () => {
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [["BUG"]]);
  assert.ok((await tasks.update(task!.id, { kind: "document", workflowId: null, model: "local-model" })).ok);
  assert.equal((await refresh(src, tasks, [githubIssue(src, 1, ["feature"])])).conflicted, 1);
  const review = sourceSyncReviews([src])[0]!;
  assert.equal(review.local.kind, "document");
  assert.equal(review.remote?.kind, "ship");
  assert.deepEqual(review.conflicts, ["kind"]);

  const config = GithubIssuesConfigSchema.parse(src.config);
  const changed = { ...src, config: { ...config, kindMapping: { enabled: true, rules: [{ label: "feature", kind: "scout" }] } } };
  setTaskSourcesConfig({ sources: [changed] });
  const originalBaseline = getSourceSync(task!.id)!.baseline;
  const viewAfterEdit = sourceSyncReviews([changed])[0]!;
  assert.equal(viewAfterEdit.remote, null);
  assert.deepEqual(viewAfterEdit.conflicts, []);
  for (const version of [review.version, viewAfterEdit.version]) {
    assert.equal((await resolveSourceSync(changed, task!.id, version, "source", tasks)).ok, false);
  }
  assert.equal(getTask(task!.id)!.kind, "document");
  assert.deepEqual(getSourceSync(task!.id)!.baseline, originalBaseline);

  const paused = { ...src, config: { ...config, kindMapping: { ...config.kindMapping, enabled: false } } };
  setTaskSourcesConfig({ sources: [paused] });
  assert.equal(sourceSyncReviews([paused])[0]!.remote, null);
  assert.equal((await resolveSourceSync(paused, task!.id, review.version, "source", tasks)).ok, false);
  assert.equal((await refresh(paused, tasks, [githubIssue(paused, 1, ["bug"])])).unchanged, 1);
  assert.equal(getTask(task!.id)!.kind, "document");

  setTaskSourcesConfig({ sources: [changed] });
  assert.equal((await refresh(changed, tasks, [githubIssue(changed, 1, ["feature"])])).conflicted, 1);
  const current = sourceSyncReviews([changed])[0]!;
  assert.equal(current.remote?.kind, "scout");
  assert.ok((await resolveSourceSync(changed, task!.id, current.version, "local", tasks)).ok);
  assert.equal((await refresh(changed, tasks, [githubIssue(changed, 1, ["feature"])])).unchanged, 1);

  const another = githubIssue(changed, 1, []);
  assert.equal((await refresh(changed, tasks, [another])).conflicted, 1);
  assert.ok((await resolveSourceSync(changed, task!.id, sourceSyncReviews([changed])[0]!.version, "source", tasks)).ok);
  const resolved = getTask(task!.id)!;
  assert.equal(resolved.kind, "ship");
  assert.equal(resolved.workflowId, null);
  assert.equal(resolved.model, "local-model");
  assert.equal(resolved.agent, task!.agent);
});

test("pausing and re-enabling identical rules retires the old kind proposal until the next sweep", async () => {
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [["bug"]]);
  assert.ok((await tasks.update(task!.id, { kind: "document" })).ok);
  const remote = githubIssue(src, 1, ["feature"]);
  assert.equal((await refresh(src, tasks, [remote])).conflicted, 1);
  const review = sourceSyncReviews([src])[0]!;
  assert.deepEqual(review.conflicts, ["kind"]);
  const before = getSourceSync(task!.id)!;

  const config = GithubIssuesConfigSchema.parse(src.config);
  const paused = { ...src, config: { ...config, kindMapping: { ...config.kindMapping, enabled: false } } };
  setTaskSourcesConfig({ sources: [paused] });
  setTaskSourcesConfig({ sources: [src] });
  const resumed = sourceSyncReviews([src])[0]!;
  assert.deepEqual(resumed.conflicts, []);
  assert.equal(resumed.remote, null);
  assert.equal((await resolveSourceSync(src, task!.id, review.version, "source", tasks)).ok, false);
  assert.equal(getTask(task!.id)!.kind, "document");
  assert.deepEqual(getSourceSync(task!.id)!.baseline, before.baseline);

  assert.equal((await refresh(src, tasks, [remote])).conflicted, 1);
  const fresh = sourceSyncReviews([src])[0]!;
  assert.deepEqual(fresh.conflicts, ["kind"]);
  assert.ok((await resolveSourceSync(src, task!.id, fresh.version, "source", tasks)).ok);
  assert.equal(getTask(task!.id)!.kind, "ship");
});

test("an enabled rule edit leaves a brief conflict actionable while retiring its stale kind proposal", async () => {
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [["bug"]]);
  const localBrief = { title: "Local title", intent: "Local investigation notes" };
  assert.ok((await tasks.update(task!.id, { ...localBrief, kind: "document" })).ok);
  const remote = { ...githubIssue(src, 1, ["feature"]), title: "Upstream title", intent: "Upstream details" };
  assert.equal((await refresh(src, tasks, [remote])).conflicted, 1);
  const originalReview = sourceSyncReviews([src])[0]!;
  assert.deepEqual(originalReview.conflicts, ["brief", "kind"]);
  assert.equal(originalReview.remote?.kind, "ship");
  const originalKind = getSourceSync(task!.id)!.baseline!.kind;
  assert.equal(originalKind, "bugfix");
  const config = GithubIssuesConfigSchema.parse(src.config);
  const changed = {
    ...src, config: { ...config, kindMapping: { enabled: true, rules: [{ label: "feature", kind: "scout" }] } },
  };
  setTaskSourcesConfig({ sources: [changed] });

  const briefReview = sourceSyncReviews([changed])[0]!;
  assert.deepEqual(briefReview.conflicts, ["brief"]);
  assert.equal(briefReview.remote?.title, remote.title);
  assert.equal(briefReview.remote?.intent, remote.intent);
  assert.ok((await resolveSourceSync(changed, task!.id, briefReview.version, "source", tasks)).ok);
  const updated = getTask(task!.id)!;
  assert.equal(updated.title, remote.title);
  assert.equal(updated.intent, remote.intent);
  assert.equal(updated.kind, "document");
  const accepted = getSourceSync(task!.id)!;
  assert.equal(accepted.baseline!.title, remote.title);
  assert.equal(accepted.baseline!.intent, remote.intent);
  assert.equal(accepted.baseline!.kind, originalKind);
  assert.equal(accepted.pending, null);
});

test("TaskManager refuses a source kind change without kind provenance before persisting content", async (t) => {
  const { tasks, imported: [task] } = await importGitHubIssues();
  const stored = getTask(task!.id);
  const before = getSourceSync(task!.id);
  const local = localSourceContent(task!, null, true);
  const persist = t.mock.fn();
  const result = await tasks.applySourceContent(task!.id, task!.source!, local, {
    ...local, title: "Updated source title", kind: "bugfix",
  }, persist, () => true);

  assert.deepEqual(result, { ok: false, kindRefusal: true, error: "the source did not supply kind provenance" });
  assert.equal(persist.mock.callCount(), 0);
  assert.deepEqual(getTask(task!.id), stored);
  assert.deepEqual(getSourceSync(task!.id), before);
});

test("kind preparation refusal reports the reason and preserves the task and accepted baseline", async () => {
  const reason = "Mission Control tools are unavailable";
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [[]],
    async () => ({ available: false, reason }));
  const local = getTask(task!.id);
  const before = getSourceSync(task!.id)!;
  const remote = { ...githubIssue(src, 1, ["bug"]), title: "Updated source title" };
  assert.deepEqual(await refresh(src, tasks, [remote]), { updated: 0, unchanged: 0, conflicted: 0, skipped: 1 });
  assert.deepEqual(getTask(task!.id), local);
  const after = getSourceSync(task!.id)!;
  assert.deepEqual(after.baseline, before.baseline);
  assert.deepEqual(after.kindDefaults, before.kindDefaults);
  assert.equal(after.appliedAt, before.appliedAt);
  assert.equal(sourceSyncReviews([src])[0]!.error,
    `The source's task kind could not be applied: ${reason}. The task was kept as it is.`);
});

test("invalid Skills settings refuse a mapped plan kind and preserve the accepted baseline", async (t) => {
  const config = GithubIssuesConfigSchema.parse({
    copyLabels: false, kindMapping: { rules: [{ label: "proposal", kind: "plan" }] },
  });
  const { src, tasks, imported: [task] } = await importGitHubIssues({ config });
  const local = getTask(task!.id);
  const before = getSourceSync(task!.id)!;
  openDb().prepare("INSERT INTO app_config (key, value) VALUES (?, ?)")
    .run(APP_CONFIG_ENTRIES.skills.key, JSON.stringify({ planStorage: "invalid" }));
  t.after(() => deleteAppConfig(APP_CONFIG_ENTRIES.skills));

  const remote = { ...githubIssue(src, 1, ["proposal"]), title: "Proposed plan" };
  assert.deepEqual(await refresh(src, tasks, [remote]), { updated: 0, unchanged: 0, conflicted: 0, skipped: 1 });
  assert.deepEqual(getTask(task!.id), local);
  const after = getSourceSync(task!.id)!;
  assert.deepEqual(after.baseline, before.baseline);
  assert.deepEqual(after.kindDefaults, before.kindDefaults);
  assert.match(sourceSyncReviews([src])[0]!.error ?? "", /The source's task kind could not be applied: Stored Skills settings are invalid/);
});

test("Use source reports a kind preparation refusal and preserves the pending review and baseline", async () => {
  const reason = "Mission Control tools are unavailable";
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [[]],
    async () => ({ available: false, reason }));
  assert.ok((await tasks.update(task!.id, { kind: "document" })).ok);
  assert.equal((await refresh(src, tasks, [githubIssue(src, 1, ["bug"])])).conflicted, 1);
  const review = sourceSyncReviews([src])[0]!;
  assert.deepEqual(review.conflicts, ["kind"]);
  assert.equal(review.remote?.kind, "bugfix");
  const local = getTask(task!.id);
  const before = getSourceSync(task!.id)!;

  assert.deepEqual(await resolveSourceSync(src, task!.id, review.version, "source", tasks), {
    ok: false, error: `The source's task kind could not be applied: ${reason}. The task was kept as it is.`,
  });
  assert.deepEqual(getTask(task!.id), local);
  assert.deepEqual(getSourceSync(task!.id), before);
  assert.deepEqual(sourceSyncReviews([src])[0], review);
});

test("a task that starts during kind preparation keeps its local kind and accepted baseline", async () => {
  const entered = deferred();
  const resume = deferred();
  const { src, tasks, registry, imported: [task] } = await importGitHubIssues({}, [[]], async () => {
    entered.resolve();
    await resume.promise;
    return { available: true, reason: null };
  });
  const before = getSourceSync(task!.id)!;
  const result = refresh(src, tasks, [{ ...githubIssue(src, 1, ["bug"]), title: "Updated source title" }]);
  try {
    const reachedProbe = await Promise.race([entered.promise.then(() => true), result.then(() => false)]);
    assert.equal(reachedProbe, true, "kind preparation reached the tools probe before refresh settled");
    registry.upsertTask({ ...task!, status: "running", dispatchedAt: Date.now() });
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await result, { updated: 0, unchanged: 0, conflicted: 0, skipped: 1 });
  const running = getTask(task!.id)!;
  assert.equal(running.status, "running");
  assert.equal(running.kind, task!.kind);
  assert.equal(running.workflowId, task!.workflowId);
  assert.equal(running.title, task!.title);
  const after = getSourceSync(task!.id)!;
  assert.deepEqual(after.baseline, before.baseline);
  assert.deepEqual(after.kindDefaults, before.kindDefaults);
  assert.equal(after.appliedAt, before.appliedAt);
});

test("a mapping edit during kind preparation preserves the task and accepted baseline", async () => {
  const entered = deferred();
  const resume = deferred();
  const { src, tasks, imported: [task] } = await importGitHubIssues({}, [[]], async () => {
    entered.resolve();
    await resume.promise;
    return { available: true, reason: null };
  });
  const before = getSourceSync(task!.id)!;
  const local = getTask(task!.id);
  const config = GithubIssuesConfigSchema.parse(src.config);
  const edited = {
    ...src,
    config: { ...config, kindMapping: { enabled: true, rules: [{ label: "bug", kind: "document" }] } },
  };
  const result = refresh(src, tasks, [{ ...githubIssue(src, 1, ["bug"]), title: "Updated source title" }]);
  try {
    const reachedProbe = await Promise.race([entered.promise.then(() => true), result.then(() => false)]);
    assert.equal(reachedProbe, true, "kind preparation reached the tools probe before refresh settled");
    setTaskSourcesConfig({ sources: [edited] });
  } finally {
    resume.resolve();
  }

  assert.deepEqual(await result, { updated: 0, unchanged: 0, conflicted: 0, skipped: 1 });
  assert.deepEqual(getTask(task!.id), local);
  const after = getSourceSync(task!.id)!;
  assert.deepEqual(after.baseline, before.baseline);
  assert.deepEqual(after.kindDefaults, before.kindDefaults);
  assert.equal(after.appliedAt, before.appliedAt);

  assert.equal((await refresh(edited, tasks, [githubIssue(edited, 1, ["bug"])])).updated, 1);
  assert.equal(getTask(task!.id)!.kind, "document");
  assert.equal(getSourceSync(task!.id)!.baseline!.kind, "document");
});

test("legacy GitHub adoption without a saved baseline proposes kind only when a rule matches", async () => {
  const { src, tasks, imported: [matched, unmatched] } = await importGitHubIssues({}, [[], []]);
  assert.ok((await tasks.update(unmatched!.id, { kind: "document" })).ok);
  const clearHistory = openDb().prepare("DELETE FROM task_source_sync WHERE task_id = ?");
  clearHistory.run(matched!.id);
  clearHistory.run(unmatched!.id);
  const items = [
    { ...githubIssue(src, 1, ["BUG"]), title: "Matched legacy issue" },
    { ...githubIssue(src, 2, ["Type: Bug"]), title: "Unmatched legacy issue" },
  ];
  assert.deepEqual(await refresh(src, tasks, items), { updated: 0, unchanged: 0, conflicted: 2, skipped: 0 });
  assert.equal(getTask(matched!.id)!.kind, "ship");
  assert.equal(getTask(unmatched!.id)!.kind, "document");

  const reviews = sourceSyncReviews([src]);
  const matchedReview = reviews.find(review => review.taskId === matched!.id)!;
  const unmatchedReview = reviews.find(review => review.taskId === unmatched!.id)!;
  assert.equal(matchedReview.adoption, true);
  assert.equal(unmatchedReview.adoption, true);
  assert.deepEqual(matchedReview.conflicts, ["brief", "priority", "labels", "dependencies", "kind"]);
  assert.deepEqual(unmatchedReview.conflicts, ["brief", "priority", "labels", "dependencies"]);
  assert.equal(matchedReview.remote?.kind, "bugfix");

  for (const review of [matchedReview, unmatchedReview]) {
    assert.equal((await resolveSourceSync(src, review.taskId, review.version, "source", tasks)).ok, true);
    assert.equal(getSourceSync(review.taskId)!.origin, "imported");
    assert.equal(getTask(review.taskId)!.title, review.remote!.title);
  }
  assert.equal(getTask(matched!.id)!.kind, "bugfix");
  assert.equal(getTask(unmatched!.id)!.kind, "document");
  assert.equal(getSourceSync(matched!.id)!.baseline!.kind, "bugfix");
  assert.equal(getSourceSync(unmatched!.id)!.baseline!.kind, undefined);
});

test("old GitHub imports need kind review for existing matches and keep local choices when unlabeled", async () => {
  const { src, tasks, imported: [matched, plain] } = await importGitHubIssues({}, [[], []]);
  for (const task of [matched!, plain!]) {
    const record = getSourceSync(task.id)!;
    delete record.kindDefaults;
    delete record.baseline!.kind;
    saveSourceSync(task.id, src.id, record);
  }
  const items = [githubIssue(src, 1, ["bug"]), githubIssue(src, 2, [])];
  await tasks.update(plain!.id, { kind: "document" });
  const result = await refresh(src, tasks, items);
  assert.equal(result.conflicted, 1);
  assert.equal(result.unchanged, 1);
  assert.equal(getTask(plain!.id)!.kind, "document");
  assert.equal(getTask(matched!.id)!.kind, "ship");
  const review = sourceSyncReviews([src]).find(item => item.taskId === matched!.id)!;
  assert.deepEqual(review.conflicts, ["kind"]);
  assert.ok((await resolveSourceSync(src, matched!.id, review.version, "source", tasks)).ok);
  assert.equal(getTask(matched!.id)!.kind, "bugfix");
  assert.equal(getTask(matched!.id)!.workflowId, matched!.workflowId);
});

test("kind mapping does not rewrite running, completed, or pushed tasks, or affect Jira refresh", async () => {
  const { src, tasks, registry, imported: [running, completed] } = await importGitHubIssues({}, [[], []]);
  registry.upsertTask({ ...running!, status: "running", dispatchedAt: Date.now() });
  registry.upsertTask({ ...completed!, status: "done", dispatchedAt: Date.now() });
  const pushed = mkTask({ id: "new-push", kind: "document", source: null });
  registry.upsertTask(pushed);
  assert.ok(tasks.attachSource(pushed.id, candidate(3).ref).ok);
  const items = [1, 2, 3].map(number => githubIssue(src, number, ["BUG"]));
  assert.equal((await refresh(src, tasks, items)).updated, 0);
  assert.deepEqual([running!, completed!, pushed].map(task => getTask(task.id)!.kind), ["ship", "ship", "document"]);

  const jira = TaskSourceInstanceSchema.parse({ id: "s", kind: "jira", repoRoot: "/repo",
    keepUpdated: true, config: { site: "acme.atlassian.net", jql: "project = MC" } });
  setTaskSourcesConfig({ sources: [jira] });
  const initial = { ...candidate(4), labels: ["bug"] };
  await ingestSweep(jira, { items: [initial], error: null }, tasks, {
    resolveRepoRoot: async () => ({ ok: true, repoRoot: "/repo" }),
  });
  const task = tasks.list().find(task => task.source?.externalId === initial.ref.externalId)!;
  assert.equal(task.kind, "ship");
  assert.equal((await refresh(jira, tasks, [{ ...initial, kind: "bugfix", labels: ["bug", "new"] }])).updated, 1);
  assert.equal(getTask(task.id)!.kind, "ship");
});

test("a disabled mapping uses the source kind and an enabled mapping keeps the source's agent pin", async () => {
  const defaults = TaskSourceInstanceSchema.parse({ id: "s", kind: "github-issues", repoRoot: "/repo",
    defaults: { kind: "document", agent: "pi", labels: ["bug"] } }).defaults;
  const { src, tasks, imported: [task] } = await importGitHubIssues({
    defaults, config: { copyLabels: true, kindMapping: { enabled: false } },
  }, [["bug"]]);
  assert.equal(task!.kind, "document");
  assert.deepEqual(task!.labels, ["bug"]);
  assert.equal((await refresh(src, tasks, [githubIssue(src, 1, ["bug"])])).unchanged, 1);

  const active = { ...src, config: GithubIssuesConfigSchema.parse({ copyLabels: true }) };
  setTaskSourcesConfig({ sources: [active] });
  assert.equal((await refresh(active, tasks, [githubIssue(active, 1, ["bug"])])).updated, 1);
  const updated = getTask(task!.id)!;
  assert.equal(updated.kind, "bugfix");
  assert.equal(updated.agent, "pi");
  assert.equal(updated.workflowId, resolveTaskWorkflowId(undefined, "bugfix"));
  assert.deepEqual(updated.labels, ["bug"]);
});
