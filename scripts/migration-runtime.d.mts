import type { ProcessRecord } from './update-lock.mjs';
import type { MigrationPlan, MigrationPorts, MigrationPolicy } from './install-migration.mjs';
export function recordMigrationLaunch(plan: MigrationPlan): void;
export function migrationDelay(ms: number): Promise<void>;
export function boundedMigrationWait(predicate: () => boolean | Promise<boolean>, message: string, options?: {timeout?: number; delay?: (ms: number) => Promise<void>}): Promise<void>;
export function sameMigrationProcess(record: ProcessRecord | null): boolean;
export function migrationPortOccupied(port: number): Promise<boolean>;
export function migrationServicePorts(options?: {home?: string; log?: (line: string) => void}): Required<Pick<MigrationPorts, 'suspendService' | 'resumeService'>>;
export function transactionServiceHoldsPort(journal: import('./install-migration.mjs').MigrationJournal | null | undefined, port: number, deps?: {
  ld?: import('./launchd-service.mjs').Launchd; healthPid?: (port: number) => Promise<number | null>; executableOf?: (pid: number) => string | null;
}): Promise<boolean>;
export function migrationRuntimePorts(options: {mac?: import("./mac-app-lifecycle.mjs").MacAppOps; parent?: ProcessRecord; port: number; timeout?: number; inventory?: unknown; checkpoint?: (stage: string) => void; service?: Pick<MigrationPorts, 'suspendService' | 'resumeService'>}): MigrationPorts;
export function verifyMigrationAssets(bundle: string): void;
export const MIGRATION_IN_PROGRESS_NOTICE: string;
export function migrationStartupGate(options: {stateDirectory: string; runningBundle: string; nonce?: string; port: number; policy?: MigrationPolicy; timeout?: number}): Promise<{proceed: boolean; committed: boolean; fresh: boolean; notice?: string}>;
