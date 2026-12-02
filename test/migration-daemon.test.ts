import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import type { startDaemon } from '../src/main/daemon.ts';
import { tempDir } from "./temp-root.mjs";

async function daemonFixture(root: string, port: number) {
  const outfile = join(root, 'daemon.cjs');
  await build({stdin: {contents: 'export {startDaemon} from "./src/main/daemon.ts"; export {calls} from "./src/main/utility-supervisor.ts";', resolveDir: resolve('.')}, outfile,
    bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', plugins: [{name: 'daemon-boundaries', setup(b) {
      b.onResolve({filter: /utility-supervisor\.ts$/}, () => ({path: 'supervisor', namespace: 'fixture'}));
      b.onResolve({filter: /harness-runtime\.mjs$/}, (args) => args.importer.endsWith('/daemon.ts') ? {path: 'runtime', namespace: 'fixture'} : undefined);
      b.onLoad({filter: /.*/, namespace: 'fixture'}, (args) => ({contents: args.path === 'runtime'
        ? `export const PORT=${port}; export const BASE_URL="http://127.0.0.1:${port}";`
        : 'export const calls=[]; export function superviseUtilityProcess(opts) {calls.push(opts);return {stop(){}};}'}));
    }}]});
  return createRequire(import.meta.url)(outfile) as {startDaemon: typeof startDaemon; calls: {env: NodeJS.ProcessEnv}[]};
}

test('fresh migration startup rejects an occupied unhealthy port and starts only after it is absent', async (t) => {
  let mode = 'http-error';
  const server = createServer((_request, response) => {
    if (mode === 'timeout') return;
    response.writeHead(mode === 'http-error' ? 503 : 200);
    response.end(mode === 'invalid-json' ? '{' : '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const root = tempDir('mission-daemon-adapter-');
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const loaded = await daemonFixture(root, address.port);
  const options = {requireFresh: true, serverEntry: '/fixture/personal/server.mjs', webDir: '/fixture/personal/web', logPath: join(root, 'daemon.log')};
  for (mode of ['http-error', 'invalid-json', 'wrong-service', 'timeout']) {
    await assert.rejects(loaded.startDaemon(options), /previous daemon.*running/);
    assert.equal(loaded.calls.length, 0, mode);
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const started = await loaded.startDaemon(options);
  assert.equal(started.adopted, false);
  assert.equal(loaded.calls.length, 1);
  started.stop();
});

test('owned daemon launch sets configured verifier and app paths and omits absent options despite inherited values', async (t) => {
  const root = tempDir('mission-daemon-env-');
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const loaded = await daemonFixture(root, 0);
  const keys = ['MISSION_VOICE_DESKTOP_VERIFIER', 'MISSION_APP_EXECUTABLE', 'MISSION_APP_ROOT'] as const;
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {...original, MISSION_VOICE_DESKTOP_VERIFIER: 'stale', MISSION_APP_EXECUTABLE: '/old/executable', MISSION_APP_ROOT: '/old/app'};

  const options = {serverEntry: join(root, 'server.mjs'), webDir: join(root, 'web'), logPath: join(root, 'daemon.log')};
  const app = {executable: join(root, 'executable'), appRoot: join(root, 'app')};
  const voiceVerifier = () => 'fixture-key';
  const verifierEnv = {MISSION_VOICE_DESKTOP_VERIFIER: '1'};
  const appEnv = {MISSION_APP_EXECUTABLE: app.executable, MISSION_APP_ROOT: app.appRoot};
  for (const [name, launch, expected] of [
    ['both options', {voiceVerifier, app}, {...verifierEnv, ...appEnv}],
    ['verifier only', {voiceVerifier}, verifierEnv],
    ['app only', {app}, appEnv],
    ['neither option', {}, {}],
  ] as const) {
    await t.test(name, async () => {
      const previousCalls = loaded.calls.length;
      const started = await loaded.startDaemon({...options, ...launch});
      await started.stop();
      assert.equal(loaded.calls.length, previousCalls + 1);
      const {env} = loaded.calls[previousCalls]!;
      const launchEnv = Object.fromEntries(keys.filter(key => Object.hasOwn(env, key)).map(key => [key, env[key]]));
      assert.deepEqual(launchEnv, expected);
    });
  }
});
