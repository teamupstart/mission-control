import type { InstallReceipt } from '../src/shared/install-receipt-schema.mjs';
import type { LockOperations, ProcessRecord } from './update-lock.mjs';
export interface MigrationIdentity { commit: string | null; version: string | null; revision: string | null; protocol: number | null; automatic: boolean }
export interface MigrationPlan {
  kind?: "in-place" | "rename"; descriptor?: import("./install-staged-app.mjs").StagedInstallDescriptor; backup?: string; sourceDigest?: string; oldReceiptText?: string;
  protocol: number; nonce: string; source: string; target: string; stateDirectory: string;
  stagedBundle: string; stagedRevision: string; sourceIdentity: MigrationIdentity; targetIdentity: MigrationIdentity;
  oldReceipt: InstallReceipt; intendedReceipt: InstallReceipt;
}
export interface MigrationRepair { id: string; status: 'complete' | 'pending'; message: string }
export interface MigrationJournal {
  plan: MigrationPlan; owner: ProcessRecord; ownerRole: 'helper' | 'recovery'; stage: string; repairs: MigrationRepair[];
  failure?: string;
  inventory: unknown; targetProcess: ProcessRecord | null;
  retainedSwap?: {path: string; pid: number; revision: string} | null;
  service?: {state: 'stopped' | 'restarted-from-target' | 'restarted-from-source'; jobs: string[]};
}
export interface MigrationPolicy { home?: string; systemDirectory?: string }
export const MIGRATION_PROTOCOL: number;
export const MIGRATION_JOURNAL: string;
export const MIGRATION_ACK: string;
export const MIGRATION_LAUNCH: string;
export const MIGRATION_STAGES: string[];
export const MIGRATION_TIMEOUT_MS: number;
export const SERVICE_STATES: readonly string[];
export const SERVICE_STOP_ADVICE: string;
export function readMigrationJson(path: string): any;
/** Remove the launch record and any private sibling an interrupted publication left behind. */
export function removeLaunchRecords(stateDirectory: string): void;
export function atomicMigrationJson(path: string, value: unknown): void;
export function receiptDigest(receipt: InstallReceipt): string;
export function migrationBundleIdentity(bundle: string): MigrationIdentity;
export function migrationPaths(home?: string, systemDirectory?: string): { source: string; target: string };
export function validateMigrationPaths(plan: MigrationPlan, policy?: MigrationPolicy): void;
export function prepareMigration(args: { receipt: InstallReceipt; stagedBundle: string; stagedRevision: string; descriptor?: import("./install-staged-app.mjs").StagedInstallDescriptor; stateDirectory: string; home?: string; systemDirectory?: string }): MigrationPlan | null;
export function validateMigrationPlan(plan: unknown, policy?: MigrationPolicy): MigrationPlan;
export function updateMigrationReceipt(plan: MigrationPlan, changes: Partial<InstallReceipt>): MigrationPlan;
export function readMigrationJournal(stateDirectory: string, policy?: MigrationPolicy): MigrationJournal | null;
export function migrationIsCommitted(journal: MigrationJournal, receipt: InstallReceipt | null): boolean;
export function ownsMigrationTarget(plan: MigrationPlan): boolean;
export function stageMigrationTarget(plan: MigrationPlan, options?: { policy?: MigrationPolicy; checkpoint?: (stage: string) => void }): void;
export function validateMigrationTarget(plan: MigrationPlan): void;
export function migrationReceipt(stateDirectory: string): InstallReceipt;
export function withMigrationLockSync<T>(stateDirectory: string, action: (owner: ProcessRecord) => T, lock?: LockOperations): T;
export function withMigrationLock<T>(stateDirectory: string, action: (owner: ProcessRecord) => Promise<T> | T, lock?: LockOperations): Promise<T>;
export interface MigrationPorts {
  helperReady?(journal: MigrationJournal): void | Promise<void>;
  inventory?: unknown; checkpoint?: (stage: string) => void;
  waitForParent(): Promise<void>; waitForDaemonExit(journal?: MigrationJournal): Promise<void | boolean>;
  /** Waits for the bundle to empty, after the service has been stopped. Optional: `waitForParent` may do both. */
  waitForBundle?(): Promise<void>;
  /** The background service. All optional: a port set without them leaves the service alone. */
  suspendService?(scope?: {bundle: string}): Promise<{jobs: string[]; failures: Array<{label: string; message: string}>}>;
  stopService?(labels: readonly string[]): Promise<{ok: boolean; failures: Array<{label: string; message: string}>}>;
  resumeService?(labels: readonly string[], appPath: string, from?: string): Promise<{ok: boolean; failures: Array<{label: string; message: string}>} | void>;
  log?: (line: string) => void;
  /** Back up the database for the new build's migration, before that build is installed. Rejecting rolls the update back. */
  prepareDatabase?(plan: MigrationPlan): Promise<void>;
  /** Every check that can refuse the launch, run before `target-launching` is recorded. Optional: `launchTarget` may do its own. */
  prepareTargetLaunch?(plan: MigrationPlan): Promise<void>;
  launchTarget(plan: MigrationPlan): Promise<ProcessRecord>; waitForReady(journal: MigrationJournal): Promise<void>;
  stopTarget(journal: MigrationJournal): Promise<void>;
  /** `inPlace`: the relaunch after an in-place restore, which counts the restored app as reopened whoever opened it. */
  launchSource(source: string, options?: {inPlace?: boolean}): Promise<void>;
}
export function runMigration(plan: MigrationPlan, ports: MigrationPorts, options?: {policy?: MigrationPolicy; lock?: LockOperations}): Promise<{ committed: boolean; journal: MigrationJournal; error?: string; diagnostic?: string }>;
export function recoverMigration(stateDirectory: string, ports: Pick<MigrationPorts, 'stopTarget' | 'launchSource'> & Partial<MigrationPorts>, options?: {policy?: MigrationPolicy; lock?: LockOperations}): Promise<MigrationJournal | null>;
export function repairMigration(stateDirectory: string, repair: (journal: MigrationJournal) => Promise<MigrationRepair[]>, options?: {policy?: MigrationPolicy; lock?: LockOperations}): Promise<MigrationJournal | null>;

export function claimInstallReceiptWriter(stateDirectory: string): () => void;
export function keepSystemInstallation(plan: MigrationPlan): Promise<InstallReceipt>;

export function prepareInPlaceInstall(args: {descriptor: import("./install-staged-app.mjs").StagedInstallDescriptor; stateDirectory: string}): MigrationPlan;
export function migrationRollbackMessage(lead: string, cause: unknown, tail: string): string;
