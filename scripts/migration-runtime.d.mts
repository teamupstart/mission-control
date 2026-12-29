import type { ProcessRecord } from './update-lock.mjs';
import type { MigrationPlan, MigrationPorts, MigrationPolicy } from './install-migration.mjs';
export function recordMigrationLaunch(plan: MigrationPlan): void;
export function migrationDelay(ms: number): Promise<void>;
export function boundedMigrationWait(predicate: () => boolean | Promise<boolean>, message: string, options?: {timeout?: number; delay?: (ms: number) => Promise<void>}): Promise<void>;
export function sameMigrationProcess(record: ProcessRecord | null): boolean;
export function migrationPortOccupied(port: number): Promise<boolean>;
export function migrationRuntimePorts(options: {mac?: import("./mac-app-lifecycle.mjs").MacAppOps; parent?: ProcessRecord; port: number; timeout?: number; inventory?: unknown; checkpoint?: (stage: string) => void; ld?: import("./launchd-service.mjs").Launchd; home?: string; log?: (line: string) => void; probe?: typeof fetch; prepareDatabase?: typeof runDatabasePreparation}): MigrationPorts;
export function serviceDaemonOwnsPort(options: {journal: {service?: {state: string; jobs: readonly string[]}; plan: {target: string}} | null; port: number; mac?: import("./mac-app-lifecycle.mjs").MacAppOps; ld?: import("./launchd-service.mjs").Launchd; probe?: typeof fetch}): Promise<boolean>;
export function daemonPortBlocked(options: {journal: {service?: {state: string; jobs: readonly string[]}; plan: {target: string}} | null; port: number; mac?: import("./mac-app-lifecycle.mjs").MacAppOps; ld?: import("./launchd-service.mjs").Launchd; probe?: typeof fetch}): Promise<boolean>;
export interface DatabasePreparationAnswer { result: "ready" | "refused" | "unknown" | "unsupported"; message?: string }
/** `check` is bounded by `timeout`; `prepare` never is. `runtime` replaces the bundle's own runtime in tests. */
export function runDatabasePreparation(options: {bundle: string; stateDirectory: string; mode: "check" | "prepare"; timeout?: number; runtime?: {command: string; env: Record<string, string>}}): Promise<DatabasePreparationAnswer>;
export function verifyMigrationAssets(bundle: string): void;
export const MIGRATION_IN_PROGRESS_NOTICE: string;
export const MIGRATION_RECOVERY_NOTICE: string;
/** Recovery advice for an interrupted attempt, worded for its kind: only protocol-1 relocation has a retained system app. */
export function migrationRecoveryAdvice(plan: {kind?: "in-place" | "rename"}): string;
export function migrationStartupGate(options: {stateDirectory: string; runningBundle: string; nonce?: string; port: number; policy?: MigrationPolicy; timeout?: number; verifyAssets?: (bundle: string) => void; portCheck?: {mac?: import("./mac-app-lifecycle.mjs").MacAppOps; ld?: import("./launchd-service.mjs").Launchd; probe?: typeof fetch}; spawnRecovery?: typeof import("./update-helper-runtime.mjs").spawnBundledUpdateHelper; beforeLaunchRecord?: () => Promise<void>; checkDatabase?: typeof runDatabasePreparation}): Promise<{proceed: boolean; committed: boolean; fresh: boolean; notice?: string}>;
