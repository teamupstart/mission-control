import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { correlate } from '../src/server/discovery/correlate.ts';
import { directServiceChildren, independentLinuxOrphans } from '../src/server/discovery/process-origins.ts';
import { listProcessesSnapshot } from '../src/server/discovery/processes.ts';
import { darwinCheckIdentity } from '../scripts/darwin-process-identity.mjs';
import { processIdentity } from '../scripts/update-lock.mjs';

test('a narrow terminal cannot truncate the SDK lifetime command captured for update ownership', {skip: process.platform !== 'darwin'}, async () => {
  const argument = 'sdk-owned-argument-'.repeat(80);
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)', '--', argument], {stdio: ['ignore', 'pipe', 'pipe']});
  const exited = once(child, 'exit');
  const columns = process.env.COLUMNS;
  try {
    await once(child.stdout, 'data');
    process.env.COLUMNS = '80';
    const snapshot = await listProcessesSnapshot();
    assert.equal(snapshot.unknownReason, null);
    const captured = snapshot.processes.find(row => row.pid === child.pid);
    assert.ok(captured);
    assert.ok(captured.command.endsWith(argument), 'the full SDK argv must reach the lifetime fingerprint');
    assert.equal(darwinCheckIdentity(`${captured.startRaw} ${captured.command}`), darwinCheckIdentity(processIdentity(child.pid!)), 'the supervisor snapshot and detached helper must agree on this process lifetime');
  } finally {
    if (columns === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = columns;
    child.kill();
    await exited;
  }
});

test('width-limited process discovery produces the same lifetime digest as the wide update helper', async () => {
  const start = 'Wed Nov 4 10:00:00 2026';
  const command = '/Applications/Fixture.app/Contents/MacOS/driver ' + '--sdk-context='.repeat(80);
  const snapshot = await listProcessesSnapshot(async (_bin, args) => ({
    code: 0, stderr: '', outcomeUnknown: false, overflowed: false,
    stdout: args.includes('pid=,command=')
      ? `42 ${args.includes('-ww') ? command : command.slice(0, 80)}\n`
      : `501 42 1 S ?? ${start}\n`,
  }));
  assert.equal(snapshot.unknownReason, null);
  const captured = snapshot.processes[0]!;
  assert.equal(darwinCheckIdentity(`${captured.startRaw} ${captured.command}`),
    darwinCheckIdentity(`${start} ${command}`));
});

test('Linux ps discovers live Claude Code on a pts tty and drops its zombie from the board', async () => {
  const pid = 4242;
  const start = 'Mon Nov 9 18:00:00 2026';
  const snapshot = await listProcessesSnapshot(async (_bin, args) => ({
    code: 0,
    stderr: '',
    outcomeUnknown: false,
    overflowed: false,
    stdout: args.includes('pid=,command=')
      ? `${pid} /home/me/.local/share/claude/versions/2.1.204 --session-id fixture\n`
      : `${process.geteuid?.() ?? 1000} ${pid} 1 S pts/4 ${start}\n`,
  }));

  assert.equal(snapshot.unknownReason, null);
  const processRow = snapshot.processes.find(row => row.pid === pid);
  assert.ok(processRow);
  assert.equal(processRow.tty, 'pts/4');
  assert.equal(processRow.agent, 'claude');
  assert.equal(processRow.agentNative, true);

  const [session] = correlate({ procs: snapshot.processes, terminals: [] });
  assert.equal(session?.agent, 'claude');
  assert.equal(session?.nameSource, 'process');
  assert.deepEqual(session?.terminals, []);
  // The two ps reads can still supply recognizable argv and a tty for an exited agent.
  assert.deepEqual(correlate({procs: [{...processRow, zombie: true}], terminals: []}), []);
});

test('the legacy recovery inventory reports UTC births, zombies and incomplete identity rows', async () => {
  const snapshot = await listProcessesSnapshot(async (_bin, args, opts) => {
    if (args.includes('pid=,command=')) return {code: 0, outcomeUnknown: false, overflowed: false, stdout: '42 worker', stderr: ''};
    assert.equal(opts?.env?.TZ, 'UTC0');
    return {code: 0, outcomeUnknown: false, overflowed: false, stdout: '501 42 1 Z ?? Sun Nov 1 01:30:00 2026\nunparseable row', stderr: ''};
  }, {utcStart: true});
  assert.equal(snapshot.processes[0]?.startMs, Date.UTC(2026, 10, 1, 1, 30));
  assert.equal(snapshot.processes[0]?.zombie, true);
  assert.equal(snapshot.incompleteLifetimes, true);
});

test("Linux service attribution requires a direct running ExecStart with the same PID and birth", async () => {
  const unit = "Id=fixture.service\nType=exec\nSubState=running\nMainPID=42";
  const record = "{ path=/usr/bin/sleep ; argv[]=/usr/bin/sleep 600 ; ignore_errors=no ; start_time=[@1700000000] ; stop_time=[n/a] ; pid=42 ; code=(null) ; status=0/0 }";
  async function collect(properties: string, start: string) {
    return directServiceChildren([{pid: 42, startMs: 1700000000000}], async (_bin, args) => ({
      stdout: args.includes("--user") ? "" : args.includes("*.service") ? properties : start,
      stderr: "", code: 0, outcomeUnknown: false, overflowed: false
    }));
  }
  assert.deepEqual(await collect(unit, record), [42]);
  assert.deepEqual(await collect(unit.replace("exec", "forking"), record), []);
  assert.deepEqual(await collect(unit.replace("running", "exited"), record), []);
  for (const [before, after] of [["pid=42", "pid=40"], ["@1700000000", "@1699999999"], ["[n/a]", "[@1700000010]"],
    ["argv[]=", "argv[]=one\nMainPID=42\n"]] as const) {
    assert.deepEqual(await collect(unit, record.replace(before, after)), []);
  }
});

test("Linux audit proof requires a complete read on the same boot and an observation strictly inside both lifetimes", async t => {
  const host = {boot: "ab".repeat(16), namespace: "pid:[4026531836]", sid: 100};
  const processRow = {pid: 45, ppid: 1, startMs: 3000, startRaw: "", command: "", agent: null, agentNative: false, tty: null};
  const owner = {pid: 151, acquiredBy: 2000, lastWriteAt: 8000};
  const record = {_BOOT_ID: host.boot, _TRANSPORT: "audit", _AUDIT_TYPE: "1300", _PID: "45", _PPID: "1",
    _SOURCE_REALTIME_TIMESTAMP: "5100000", __REALTIME_TIMESTAMP: "7000000"};
  const collect = (fields: Partial<typeof record>, namespace = host.namespace,
    result: {code?: number; overflowed?: boolean; outcomeUnknown?: boolean} = {}) => independentLinuxOrphans([processRow], owner,
    () => ({...host, namespace}), async () => ({stdout: JSON.stringify({...record, ...fields}), stderr: "", code: 0,
      outcomeUnknown: false, overflowed: false, ...result}), () => false);
  assert.deepEqual(await collect({}), new Set([45]));
  for (const fields of [{_SOURCE_REALTIME_TIMESTAMP: "3999999"}, {__REALTIME_TIMESTAMP: "8000000"},
    {_BOOT_ID: "cd".repeat(16)}, {_AUDIT_TYPE: "1100"}, {_PID: "47"}, {_PPID: "151"}, {_TRANSPORT: "stdout"}]) {
    assert.deepEqual(await collect(fields), new Set());
  }
  assert.deepEqual(await collect({}, "pid:[4026533900]"), new Set());
  for (const [name, failure] of [["failed read", {code: 1}], ["unknown outcome", {outcomeUnknown: true}],
    ["truncated output", {overflowed: true}]] as const) {
    await t.test(name + " cannot establish independent ownership", async () => {
      assert.deepEqual(await collect({}, host.namespace, failure), new Set());
    });
  }
});
