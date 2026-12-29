// A real in-place (or app-name) install transaction on disposable bundles: the journal, receipt
// and bundle swap are the production code; only the OS ports are scripted by each test.
import type test from 'node:test';
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareStagedInstall } from '../../scripts/install-staged-app.mjs';
import { prepareInPlaceInstall } from '../../scripts/install-migration.mjs';
import { tempDir } from '../temp-root.mjs';

/** `prepareCandidate` adds files to the new build before its bytes are accepted. `rename` asks for the app-name migration: the same transaction, published under the new name. */
export function inPlaceFixture(t: test.TestContext, {rename = false, prepareCandidate}: {rename?: boolean; prepareCandidate?: (bundle: string) => void} = {}) {
  const root = realpathSync(tempDir('in-place-progress-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stateDirectory = join(root, 'state'); mkdirSync(stateDirectory);
  const apps = join(root, 'apps'); mkdirSync(apps);
  const app = join(apps, 'Mission Control.app');
  const candidate = join(root, 'candidate.app');
  for (const [path, commit] of [[app, 'a'.repeat(40)], [candidate, 'b'.repeat(40)]] as const) {
    mkdirSync(join(path, 'Contents/Resources/app'), {recursive: true});
    mkdirSync(join(path, 'Contents/MacOS'), {recursive: true});
    writeFileSync(join(path, 'Contents/MacOS/Mission Control'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(path, 'Contents/MacOS/Mission Control'), 0o755);
    writeFileSync(join(path, 'Contents/Info.plist'), '<key>CFBundleShortVersionString</key><string>1.26.0</string>');
    writeFileSync(join(path, 'Contents/Resources/app/package.json'), JSON.stringify({missionCommit: commit,
      missionInstallMigration: {protocol: 1, automatic: true}, missionInstallTransaction: {protocol: 1, appNaming: 1, receiptSchemas: [1, 2]}}));
  }
  prepareCandidate?.(candidate);
  const oldReceipt = {schema: 1, repo: 'teamupstart/mission-control', releaseTag: 'v1.26.0', installedVersion: '1.26.0',
    installedCommit: 'a'.repeat(40), sourceClone: '/source-that-must-not-be-executed', appPath: app, installedAt: '2026-10-14T00:00:00.000Z'};
  writeFileSync(join(stateDirectory, 'install-receipt.json'), `${JSON.stringify(oldReceipt, null, 2)}\n`);
  const descriptor = prepareStagedInstall({bundle: candidate, receipt: {...oldReceipt, installedCommit: 'b'.repeat(40),
    ...(rename ? {appPath: join(apps, 'Agent Mission Control.app')} : {})}});
  const plan = prepareInPlaceInstall({descriptor, stateDirectory});
  const events: string[] = [];
  const ports = {
    waitForParent: async () => {}, waitForDaemonExit: async () => {},
    launchTarget: async () => ({pid: 987654, identity: 'fixture'}), waitForReady: async () => {},
    stopTarget: async () => { events.push('stop-target'); }, launchSource: async () => { events.push('launch-source'); },
  };
  return {root, stateDirectory, app, plan, ports, events};
}
