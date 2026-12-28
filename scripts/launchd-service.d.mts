export interface RunResult { code: number; stdout: string; stderr: string }
export interface Launchd {
  domain: string;
  print(label: string): Promise<{ loaded: boolean; pid: number | null; problem?: string; owned?: boolean; stateDir?: string; port?: string }>;
  bootstrap(plist: string): Promise<RunResult>;
  bootout(label: string): Promise<RunResult>;
  terminate(label: string): Promise<RunResult>;
  kickstart(label: string): Promise<RunResult>;
}
export interface ServiceJob { label: string; role: "daemon" | "foreman"; executable: string; entry: string; workingDirectory: string; env: Record<string, string>; logPath: string }
export type PlistKind = "absent" | "owned" | "legacy" | "foreign";
export interface JobStatus { label: string; path: string; kind: PlistKind; problem?: string; loaded: boolean; pid: number | null; executable: string | null }
export type ServiceState = "unverified" | "not-installed" | "legacy" | "app-missing" | "loaded" | "not-running" | "installed-not-loaded";
export interface JobFailure { label: string; message: string }
export interface ServiceStatus { state: ServiceState; jobs: JobStatus[]; daemon: JobStatus; foreman: JobStatus; healthy: boolean | null }
export interface AppPaths { executable: string; appRoot: string; stateDir: string; env?: Record<string, string | undefined> }
export type InstallResult = { ok: true; plists: string[] } | { ok: false; reason: "foreign" | "legacy" | "launchctl"; message: string };
export const DAEMON_LABEL: string;
export const FOREMAN_LABEL: string;
export const SERVICE_LABELS: readonly string[];
export const OLDER_LABELS: readonly string[];
export const SERVICE_MARKER_KEY: string;
export const LEGACY_ENTRY: string;
export function plistPathFor(home: string, label: string): string;
export function renderPlist(job: { label: string; executable: string; entry: string; workingDirectory: string; env: Record<string, string>; logPath: string }): string;
export function serviceJobs(paths: AppPaths): ServiceJob[];
export function classifyPlist(text: string | null): PlistKind;
export function classifyOlderPlist(text: string | null): "absent" | "legacy" | "foreign";
export function plistEnv(text: string | null, key: string): string | null;
export function installedEndpoint(home: string, label?: string): { port: string | null; stateDir: string | null } | null;
export function plistExecutable(text: string | null): string | null;
export function realLaunchctl(args: string[]): Promise<RunResult>;
export function launchd(options?: { uid?: number; run?: (args: string[]) => Promise<RunResult> }): Launchd;
export function serviceStatus(options: { home: string; ld?: Launchd; health?: (daemonPid: number | null) => Promise<boolean> }): Promise<ServiceStatus>;
export function installService(options: AppPaths & { home: string; ld?: Launchd; replaceLegacy?: boolean; confirm?: () => Promise<void>; sleep?: (ms: number) => Promise<void> }): Promise<InstallResult>;
export function uninstallService(options: { home: string; stateDir?: string; ld?: Launchd; sleep?: (ms: number) => Promise<void> }): Promise<{ ok: boolean; removed: string[]; failures: JobFailure[] }>;
export function restartService(options: { home: string; ld?: Launchd }): Promise<{ ok: boolean; failures: JobFailure[] }>;
export function suspendService(options: { home: string; ld?: Launchd; sleep?: (ms: number) => Promise<void>; failures?: JobFailure[]; bundle?: string }): Promise<string[]>;
export function runsFrom(executable: string | null, app: string): boolean;
export function resumeService(options: { home: string; labels?: readonly string[]; ld?: Launchd; sleep?: (ms: number) => Promise<void>; appPath?: string; from?: string }): Promise<{ ok: boolean; failures: JobFailure[] }>;
export function stopServiceJobs(options: { labels: readonly string[]; ld?: Launchd; sleep?: (ms: number) => Promise<void> }): Promise<{ ok: boolean; failures: JobFailure[] }>;
export function retargetedExecutable(text: string | null, appPath: string): string | null;

export function serviceLockPath(home: string): string;
export function startupRemovalNotice(stateDir: string): string;
export function removalMarker(stateDir: string): string;
export function recordRemoval(stateDir: string, failure?: string): void;
export function removalFailure(stateDir: string): string | null;
