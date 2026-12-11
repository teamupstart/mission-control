import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { renderInstallBootstrap } from '../scripts/render-install-bootstrap.mjs';
import { DMG_ROOT_EXTRAS } from '../src/shared/binary-distribution.mjs';
import { tempDir } from "./temp-root.mjs";

const root = process.cwd();
const shell = renderInstallBootstrap();
// Every non-app entry electron-builder put at the root of alpha-80b1258e's published DMG.
const publishedDmgRoot = ['Read Me.txt', '.DS_Store', '.VolumeIcon.icns', '.background.tiff'];
const commit = 'a'.repeat(40);
// Main moved past the published alpha, whose Signed distribution run is still pending.
const pendingHead = 'c'.repeat(40);
// A two-digit minor proves releases are compared as versions, not as strings.
const version = '1.10.0';
type Listed = {tag_name: string; draft: boolean; prerelease: boolean; assets: {id: number; name: string; size: number; state: string}[]};
function fixture(t: test.TestContext, failure = '', appName = 'Agent Mission Control.app', inventory?: Listed[]) {
  const dir = realpathSync(tempDir('binary-bootstrap-'));
  // Retried: a run killed at its bound leaves the fake gh behind, because its output goes to files
  // rather than the pipes spawnSync waits on. Under load that gh is still starting up and appends
  // its first line to tools.log while the directory is being deleted, which fails a plain recursive
  // delete with ENOTEMPTY. `maxRetries` backs off on exactly that; gh writes nothing further.
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}));
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const candidate = join(dir, 'candidate.app');
  const alpha = failure === 'alpha' || failure === 'missing-alpha' || failure === 'alpha-pending';
  mkdirSync(join(candidate, 'Contents/MacOS'), {recursive: true});
  mkdirSync(join(candidate, 'Contents/Resources/app/scripts'), {recursive: true});
  const log = join(dir, 'tools.log'); writeFileSync(log, '');
  writeFileSync(join(candidate, 'Contents/Info.plist'), JSON.stringify({CFBundleIdentifier: 'com.mission-control.app', CFBundleExecutable: 'Mission Control'}));
  writeFileSync(join(candidate, 'Contents/Resources/app/package.json'), JSON.stringify({missionBinary: {...(appName === 'Agent Mission Control.app' && failure !== 'signed-name' ? {appBundleName: appName} : {}), commit: failure === 'identity' ? 'b'.repeat(40) : commit, version}}));
  writeFileSync(join(candidate, 'Contents/MacOS/Mission Control'), '#!/bin/bash\nprintf "runtime:%s\\n" "$@" >> "$PROBE_LOG"\n[[ $ELECTRON_RUN_AS_NODE == 1 ]]\n', {mode: 0o755});
  if (failure === 'symlink') symlinkSync('/etc/passwd', join(candidate, 'Contents/escape'));
  if (failure === 'symlink-parent') symlinkSync('..', join(candidate, 'escape'));
  if (failure === 'internal-links') {
    const framework = join(candidate, 'Contents/Frameworks/Fixture.framework');
    mkdirSync(join(framework, 'Versions/A'), {recursive: true});
    writeFileSync(join(framework, 'Versions/A/Fixture'), 'framework fixture');
    symlinkSync('A', join(framework, 'Versions/Current'));
    symlinkSync('Versions/Current/Fixture', join(framework, 'Fixture'));
    symlinkSync('MacOS/../MacOS/Mission Control', join(candidate, 'Contents/internal'));
  }
  // The fake gh also writes diagnostics under the download's per-file limit.
  // An 18-byte DMG caps that growing log at 1 KiB on Linux; use a realistic
  // minimum payload so logging cannot fail before the fixture downloads it.
  const dmg = Buffer.alloc(64 * 1024, 'signed dmg fixture');
  const manifest = {protocol: 1, ...(appName === 'Agent Mission Control.app' ? {appBundleName: failure === 'manifest-name' ? 'Unrelated.app' : appName} : {}), repo: 'teamupstart/mission-control', bundleId: 'com.mission-control.app',
    channel: alpha ? 'alpha' : 'stable', releaseTag: alpha ? null : `v${version}`, version, commit, platform: 'darwin', arch: failure === 'manifest-arch' ? 'x64' : 'arm64',
    minimumSystemVersion: '12.0', helperProtocol: {min: 1, max: 1}, assets: [
      {kind: 'app-zip', id: '12', name: 'app.zip', bytes: 3, sha256: 'a'.repeat(64)},
      {kind: 'dmg', id: '13', name: 'app.dmg', bytes: dmg.length, sha256: failure === 'digest' ? 'b'.repeat(64) : createHash('sha256').update(dmg).digest('hex')},
    ]};
  const release: Listed = {tag_name: alpha ? `alpha-${commit}` : `v${version}`, draft: false, prerelease: alpha, assets: [
    {id: 11, name: 'mission-control-manifest.json', size: 1024, state: 'uploaded'},
    ...manifest.assets.map(a => ({id: Number(a.id), name: a.name, size: a.bytes, state: 'uploaded'})),
  ]};
  if (failure === 'incomplete') release.assets.pop();
  if (failure === 'no-manifest') release.assets.shift();
  const listing = inventory ?? (failure === 'missing-alpha' ? [] : [release]);
  const script = `#!${process.execPath}
import {appendFileSync,readFileSync,writeFileSync,statSync,cpSync,mkdirSync,mkdtempSync} from 'node:fs';
import {basename,join} from 'node:path';
const tool=basename(process.argv[1]), args=process.argv.slice(2), fail=${JSON.stringify(failure)};
appendFileSync(${JSON.stringify(log)}, tool+':'+JSON.stringify(args)+'\\n');
if(tool==='gh') {
  const endpoint=args[3];
  // A stalled download. It gives up on its own: spawnSync kills only bash at its bound and then
  // waits for every process still holding its pipes, so a gh that never exits would hang the test.
  if(fail==='hang') {Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000);process.exit(1);}
  if(fail==='transport') {console.error('error connecting to api.github.com');process.exit(1);}
  if((fail.startsWith('missing-')||fail==='no-access')&&endpoint.includes('/releases/tags/')) {console.error('gh: Not Found (HTTP 404)');process.exit(1);}
  if(fail==='no-access'&&endpoint.includes('/releases?')) {console.error('gh: Not Found (HTTP 404)');process.exit(1);}
  if(fail==='no-access'&&endpoint==='repos/teamupstart/mission-control') {console.error('gh: Not Found (HTTP 404)');process.exit(1);}
  if(endpoint.endsWith('/assets/11')) process.stdout.write(fail==='oversize'?'x'.repeat(20000):fail==='malformed'?'invalid':${JSON.stringify(JSON.stringify(manifest))});
  else if(endpoint.endsWith('/assets/13')) process.stdout.write(fail==='truncated'?'short':${JSON.stringify(dmg.toString())});
  else if(endpoint.includes('/releases?')) console.log(endpoint.endsWith('&page=1')?${JSON.stringify(JSON.stringify(listing))}:'[]');
  else if(endpoint.includes('/commits?')) console.log(endpoint.endsWith('&page=1')?JSON.stringify((fail==='alpha-pending'?[${JSON.stringify(pendingHead)}]:[]).concat(${JSON.stringify(commit)}).map(sha=>({sha}))):'[]');
  else if(endpoint.endsWith('/commits/main')) console.log(JSON.stringify({sha:fail==='alpha-pending'?${JSON.stringify(pendingHead)}:${JSON.stringify(commit)}}));
  else if(endpoint.includes('/commits/')) console.log(JSON.stringify({sha:${JSON.stringify(commit)}}));
  else console.log(${JSON.stringify(JSON.stringify(release))});
} else if(tool==='plutil') {
  try { let v=JSON.parse(readFileSync(args.at(-1),'utf8')); for(const part of args[1].split('.')) v=v[part]; if(v===undefined)process.exit(1); console.log(typeof v==='object'?JSON.stringify(v):v); } catch {process.exit(1);}
} else if(tool==='uname') console.log(args[0]==='-s'?'Darwin':'arm64');
else if(tool==='sw_vers') console.log('12.7.6');
else if(tool==='mktemp') console.log(mkdtempSync(${JSON.stringify(join(dir, 'private-'))}));
else if(tool==='stat') console.log(statSync(args.at(-1)).size);
else if(tool==='od') console.log(fail==='architecture'?'ce fa ed fe 07 00 00 00':'cf fa ed fe 0c 00 00 01');
else if(tool==='codesign') {if(fail==='signer')process.exit(1);}
else if(tool==='spctl') {console.error(fail==='notarization'?'source=Developer ID':'source=Notarized Developer ID');}
else if(tool==='hdiutil') {if(args[0]==='attach') {if(fail==='mount')process.exit(1);for(const name of ${JSON.stringify(publishedDmgRoot)})writeFileSync(join(args.at(-1),name),'volume metadata');if(fail==='stray-root')writeFileSync(join(args.at(-1),'payload.command'),'#!/bin/sh');cpSync(${JSON.stringify(candidate)},join(args.at(-1),fail==='root-mismatch'?'Mission Control.app':${JSON.stringify(appName)}),{recursive:true,verbatimSymlinks:true});if(fail==='mixed-root')cpSync(${JSON.stringify(candidate)},join(args.at(-1),'Mission Control.app'),{recursive:true});}}
else if(tool==='ditto') cpSync(args[0],args[1],{recursive:true,verbatimSymlinks:true});
else {process.exit(99);}
`;
  const mocked = ['gh', 'plutil', 'uname', 'sw_vers', 'mktemp', 'stat', 'od', 'codesign', 'spctl', 'hdiutil', 'ditto'];
  for (const tool of mocked) writeFileSync(join(bin, tool), script, {mode: 0o755});
  for (const tool of ['node', 'npm', 'npx', 'git', 'xcode-select', 'xcrun']) writeFileSync(join(bin, tool), `#!/bin/bash\necho forbidden:${tool} >> "$PROBE_LOG"\nexit 99\n`, {mode: 0o755});
  if (failure === 'missing-gh') rmSync(join(bin, 'gh'));
  let input = shell;
  // Fixture-only OS substitution. Production has no environment bypass for trust checks.
  for (const tool of mocked.filter(t => t !== 'gh')) input = input.replaceAll(`/usr/bin/${tool}`, join(bin, tool)).replaceAll(`/usr/sbin/${tool}`, join(bin, tool));
  // Missing fixture tools must stay missing even on hosts with gh installed.
  // Production OS utilities use absolute paths; PATH contains only our probes.
  // Every fake tool is a Node process, and a complete run starts about 75 of them (55 are
  // plutil reads), each ~130ms before it does anything. That is 10-15s on an idle host and
  // several times that under the full suite's concurrency, where 60s killed correct runs.
  // The bound only has to catch a hang, so it is wide, and hitting it fails as a timeout
  // rather than as an empty-stderr mismatch that reads like a refusal that never happened.
  return {log, run: (args: string[] = [], {timeoutMs = BOOTSTRAP_BOUND_MS}: {timeoutMs?: number} = {}) => {
    const result = spawnSync('/bin/bash', ['-s', '--', ...args], {input, env: {...process.env, PATH: bin, PROBE_LOG: log}, encoding: 'utf8', timeout: timeoutMs});
    // The code is always there; the signal only when one is reported, and which one is not
    // stable (SIGTERM from the kill on macOS, none or SIGPIPE on Linux CI).
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code ?? result.error.message;
      throw new Error(`bootstrap did not finish within ${timeoutMs / 1000}s (${code}${result.signal ? `, ${result.signal}` : ''})`, {cause: result.error});
    }
    return result;
  }};
}

/** A hang guard for one fixture run, far above a correct run's time on a loaded host. */
const BOOTSTRAP_BOUND_MS = 240_000;

test('standalone bootstrap stays generated from the shipped publisher policy', () => {
  assert.equal(readFileSync(join(root, 'scripts/install.sh'), 'utf8'), shell);
});
test('bootstrap DMG root check is rendered from the shared allow-list', () => {
  const words = shell.match(/case "\$\{entry##\*\/\}" in "\$app_bundle"\|([^)]*)\)/)?.[1];
  assert.deepEqual(words?.split('|').map((word) => word.slice(1, -1)), [...DMG_ROOT_EXTRAS]);
  for (const name of publishedDmgRoot) assert.ok(DMG_ROOT_EXTRAS.includes(name), name);
});
test('native bootstrap verifies twice, unmounts, and forwards quoted options without host build tools', t => {
  const f = fixture(t); const result = f.run(['--apps-dir', '/A folder/Applications', '--dry-run']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const log = readFileSync(f.log, 'utf8');
  assert.doesNotMatch(log, /forbidden:/);
  assert.match(log, /runtime:--apps-dir\nruntime:\/A folder\/Applications\nruntime:--dry-run/);
  assert.ok(log.lastIndexOf('codesign:') < log.indexOf('runtime:'));
  assert.ok(log.indexOf('hdiutil:["detach"') < log.indexOf('runtime:'));
  assert.equal((log.match(/codesign:/g) ?? []).length, 3);
});
for (const [failure, message] of Object.entries({
  'manifest-name': /Unsupported app bundle name/,
  'signed-name': /signed app name differs/,
  'root-mismatch': /unexpected entry|Unexpected DMG|does not contain|unexpected DMG|exactly one/i,
  'mixed-root': /unexpected entry|Unexpected DMG|does not contain|unexpected DMG|exactly one/i,
  'stray-root': /Unexpected DMG root/,
  'missing-gh': /GitHub CLI \(gh\) is required/,
  identity: /signed app differs from the selected release/,
  oversize: /Canonical download failed|Download exceeds its size limit/,
  truncated: /DMG size or SHA-256 mismatch/,
  'no-manifest': /no ready binary/,
  malformed: /Missing or invalid metadata/,
  'manifest-arch': /Unexpected manifest identity or protocol/,
  digest: /DMG size or SHA-256 mismatch/,
  incomplete: /ready release is incomplete/,
  signer: /DMG publisher verification failed/,
  notarization: /DMG is not notarized/,
  architecture: /app is not an arm64 executable/,
  mount: /Could not mount the DMG read-only/,
  symlink: /app contains an escaping or invalid link/,
  'symlink-parent': /app contains an escaping or invalid link/,
})) {
  test(`bootstrap refuses ${failure} before executing downloaded code`, t => {
    // A plain run skips a release without a manifest, so name that release explicitly.
    const f = fixture(t, failure); const result = f.run(failure === 'no-manifest' ? ['--ref', `v${version}`] : []);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /runtime:|forbidden:/);
  });
}
test('a fixture run that outlives its bound fails as a timeout, not as a missing refusal', t => {
  // The incident this pins: a correct run killed at the bound printed nothing, and the refusal
  // tests then reported an empty stderr - which reads exactly like a refusal that never fired.
  const f = fixture(t, 'hang');
  assert.throws(() => f.run([], {timeoutMs: 500}), (error: Error) => {
    // Which signal ends bash is a race - the kill, or a closed stdin pipe (SIGPIPE on Linux) -
    // and some platforms report none, so the diagnostic is pinned on the bound and the code.
    assert.match(error.message, /^bootstrap did not finish within 0\.5s \(ETIMEDOUT(, SIG[A-Z0-9]+)?\)$/);
    assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT');
    return true;
  });
  // Killed while stalled on the first download, before anything downloaded could run.
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /runtime:|forbidden:/);
});
for (const args of [['--scope','user','--scope','system'], ['--scope','user','--apps-dir','/somewhere'], ['--ref','main'], ['--repo','someone/fork'], ['--temporary-source'], ['--from-staged','/app']]) {
  test(`bootstrap rejects unsupported selection ${args.join(' ')}`, t => {
    const f = fixture(t); assert.notEqual(f.run(args).status, 0);
    assert.equal(readFileSync(f.log, 'utf8'), '');
  });
}

const ready = (tag_name: string, extra: Partial<Listed> = {}): Listed => ({tag_name, draft: false, prerelease: tag_name.startsWith('alpha-'), assets: [
  {id: 90, name: 'app.dmg', size: 64, state: 'uploaded'}, {id: 91, name: 'mission-control-manifest.json', size: 1024, state: 'uploaded'}], ...extra});

test('a default install selects the newest ready stable version, never merely the newest release record', t => {
  const f = fixture(t, '', undefined, [
    ready('v1.11.0', {assets: [{id: 92, name: 'app.dmg', size: 64, state: 'uploaded'}]}),
    ready('v1.12.0', {assets: [{id: 93, name: 'mission-control-manifest.json', size: 1024, state: 'new'}]}),
    ready('v2.0.0', {draft: true}), ready('v3.0.0', {prerelease: true}), ready(`alpha-${'d'.repeat(40)}`),
    ready('v1.9.0'), ready(`v${version}`), ready('v1.2.30'),
  ]);
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const log = readFileSync(f.log, 'utf8');
  assert.ok(log.includes('"repos/teamupstart/mission-control/releases?per_page=100&page=1"'));
  assert.deepEqual(log.match(/releases\/tags\/[^"]+/g), [`releases/tags/v${version}`]);
  assert.doesNotMatch(log, /releases\/latest|commits\/main|forbidden:/);
  assert.doesNotMatch(result.stderr, /alpha/);
});

test('a default install falls back to the newest alpha while no stable release has a ready binary', t => {
  const f = fixture(t, 'alpha', undefined, [ready('v1.27.2', {assets: []}), ready(`alpha-${commit}`)]);
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /No stable release has a ready binary yet; installing the newest alpha\. The app offers stable releases as they publish\./);
  const log = readFileSync(f.log, 'utf8');
  assert.deepEqual(log.match(/releases\/tags\/[^"]+/g), [`releases/tags/alpha-${commit}`]);
  assert.match(log, /runtime:--dry-run/);
});

test('an explicit stable channel never falls back to alpha', t => {
  const f = fixture(t, 'alpha'); const result = f.run(['--channel', 'stable']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No stable release has a ready binary yet\. Pin one with --ref vX\.Y\.Z once it publishes, or follow main with --channel alpha/);
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /commits\/main|releases\/tags\/|runtime:|forbidden:/);
});

test('alpha bootstrap installs main\'s exact head when its alpha is ready', t => {
  const f = fixture(t, 'alpha'); const result = f.run(['--channel', 'alpha', '--dry-run']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /behind main/);
  const log = readFileSync(f.log, 'utf8');
  assert.match(log, /commits\/main/); assert.ok(log.includes(`releases/tags/alpha-${commit}`));
  assert.doesNotMatch(log, /releases\/latest|forbidden:/);
});

test('alpha bootstrap installs the newest published ancestor while main\'s head is still publishing', t => {
  const f = fixture(t, 'alpha-pending'); const result = f.run(['--channel', 'alpha', '--dry-run']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp(`Main ${pendingHead} has no published alpha yet; .*Installing the newest published alpha, 1 commit\\(s\\) behind main\\.`));
  const log = readFileSync(f.log, 'utf8');
  assert.ok(log.includes(`"repos/teamupstart/mission-control/commits?sha=${pendingHead}&per_page=100&page=1"`), 'walks the exact head, not a moving branch');
  assert.deepEqual(log.match(/releases\/tags\/[^"]+/g), [`releases/tags/alpha-${commit}`]);
  assert.match(log, /runtime:--dry-run/);
});

test('an alpha that is not in main\'s history is never substituted', t => {
  const f = fixture(t, 'alpha', undefined, [ready(`alpha-${'e'.repeat(40)}`)]);
  const result = f.run(['--channel', 'alpha']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No commit in main's recent history has a published alpha\. .*Retry after one publishes/);
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /releases\/tags\/|runtime:|forbidden:/);
});

test('a pinned unpublished alpha names the exact commit and its recovery instead of blaming transport', t => {
  const f = fixture(t, 'missing-alpha'); const result = f.run(['--ref', commit]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Commit ${commit} has no published alpha\\..*Retry after it publishes, or pin a published alpha with --ref FULL_SHA`));
  assert.doesNotMatch(result.stderr, /Canonical download failed/);
  const log = readFileSync(f.log, 'utf8');
  assert.equal((log.match(/releases\/tags\//g) ?? []).length, 1, 'no other alpha is substituted');
  assert.ok(log.includes(`"repos/teamupstart/mission-control/releases/tags/alpha-${commit}"`), 'requests the exact alpha release');
  assert.doesNotMatch(log, /releases\/latest|releases\?|runtime:|forbidden:/);
});

test('an unpublished stable tag is named as missing', t => {
  const f = fixture(t, 'missing-stable'); const result = f.run(['--ref', 'v9.9.9']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Release v9\.9\.9 is not published\. Select an existing vX\.Y\.Z tag/);
  const log = readFileSync(f.log, 'utf8');
  assert.ok(log.includes('"repos/teamupstart/mission-control/releases/tags/v9.9.9"'), 'requests the exact stable release');
  assert.doesNotMatch(log, /runtime:|forbidden:/);
});

test('a default install with no ready release anywhere says so', t => {
  const f = fixture(t, 'missing-alpha'); const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No stable release has a ready binary yet; installing the newest alpha/);
  assert.match(result.stderr, /No commit in main's recent history has a published alpha/);
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /releases\/latest|releases\/tags\/|runtime:|forbidden:/);
});

test('a release 404 from a repository gh cannot see keeps the authentication guidance', t => {
  const f = fixture(t, 'no-access'); const result = f.run(['--ref', 'v9.9.9']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Canonical download failed\. Check gh authentication and connectivity/);
  assert.doesNotMatch(result.stderr, /is not published/);
  assert.match(readFileSync(f.log, 'utf8'), /"repos\/teamupstart\/mission-control",/);
});

test('a transport failure keeps the authentication and connectivity guidance', t => {
  const f = fixture(t, 'transport'); const result = f.run(['--channel', 'alpha']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Canonical download failed\. Check gh authentication and connectivity/);
});

test('bootstrap accepts internal framework link chains and normalized internal file targets', t => {
  const f = fixture(t, 'internal-links'); const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(f.log, 'utf8'), /runtime:/);
});

for (const channel of ['stable', 'alpha']) {
  test(`${channel} bootstrap rejects a complete historical layout before downloading or executing its installer`, t => {
    const f = fixture(t, channel === 'alpha' ? 'alpha' : '', 'Mission Control.app');
    const result = f.run(['--channel', channel, '--dry-run']);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /Select a current Agent Mission Control release/);
    const log = readFileSync(f.log, 'utf8');
    assert.match(log, /releases\/assets\/11/);
    assert.ok(log.includes(channel === 'alpha' ? `releases/tags/alpha-${commit}` : `releases/tags/v${version}`));
    assert.doesNotMatch(log, /releases\/assets\/13|codesign:|spctl:|hdiutil:|ditto:|runtime:|forbidden:/);
    if (channel === 'alpha') assert.doesNotMatch(log, /releases\/latest/);
  });
}
