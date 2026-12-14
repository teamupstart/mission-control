export const DEV_PORT: number;
export const STATE_DIR_NAME: string;
export const LOCK_DIR_NAME: string;
export const USAGE: string;

export interface DevPaths {
  stateHome: string;
  logsDir: string;
  tokenFile: string;
  claudeSettings: string;
  pluginDir: string;
  lockDir: string;
  piExtension: string;
}

export interface Launcher {
  label: string;
  /** The variable the agent's own terminal sets and the agent refuses to start under. */
  refusesEnv?: string;
  /** The variable that names the agent's binary when it is not on PATH. */
  binEnv: string;
  command(env: NodeJS.ProcessEnv, paths: DevPaths, args: string[]): { command: string; args: string[] };
}

/** The agents `LAUNCHERS` opens. Adding a launcher adds its name here. */
export type AgentName = "claude" | "pi";
export const LAUNCHERS: Readonly<Record<AgentName, Launcher>>;
export const DEFAULT_AGENT: AgentName;

export function parseArgs(argv: string[], launchers?: Readonly<Record<string, Launcher>>): { fresh: boolean; help: boolean; agent: string; harnessArgs: string[] };
export function devPaths(repoRoot: string): DevPaths;
export function stackEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupCommand(repoRoot: string): { command: string; args: string[] };
export function claudeEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function claudeCommand(env: NodeJS.ProcessEnv, paths: DevPaths, claudeArgs: string[], executable?: (path: string) => boolean): { command: string; args: string[] };
export function assertScratchHome(repoRoot: string, stateHome: string): void;
export function assertScratchInCheckout(repoRoot: string, stateHome: string): void;
export function nestedLaunchError(env: NodeJS.ProcessEnv, launcher: Pick<Launcher, "label" | "refusesEnv">): string | null;
export function acquireRunLock(lockDir: string, isAlive?: (pid: number) => boolean): () => void;
export function waitForModBuild(logFile: string, timeoutMs?: number): Promise<boolean>;
export function launcherUnavailableError(env: NodeJS.ProcessEnv, paths: DevPaths, launcher: Launcher, check?: (command: string, args: string[], options: object) => { error?: Error }): string | null;
export function processGroupOf(pid: number): number | null;
export function daemonBelongsToRun(daemonPid: unknown, serverGroup: number | undefined, groupOf?: (pid: number) => number | null): boolean;
export interface StartedChild { name: string; child: import("node:child_process").ChildProcess }
export function startChild(name: string, command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; logsDir: string; onError?: (name: string, error: Error) => void }): StartedChild;
export function stopAll(children: StartedChild[]): Promise<void>;
export function childErrorHandler(hooks: { say: (line: string) => void; stop: () => Promise<void>; exit: (code: number) => void }): (name: string, error: Error) => void;
export const LOG_NAMES: readonly string[];
export const DB_FILES: readonly string[];
export const SCRATCH_WRITE_PATHS: readonly string[];
export function logPath(logsDir: string, name: string): string;
export function runStep(name: string, command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; logsDir: string }): void;

/** What `piExtensionArgs` reads from Pi's agent directory; tests pass a fake. */
export interface PiFs {
  list(dir: string): string[];
  readJson(file: string): unknown;
  realpath(path: string): string | null;
  exists(path: string): boolean;
}
export const PI_BUILTIN_EXTENSIONS: readonly string[];
export const realPiFs: PiFs;
export function piExtensionArgs(env: NodeJS.ProcessEnv, paths: DevPaths, fs?: PiFs): { args: string[]; skipped: string[] };
export function piCommand(env: NodeJS.ProcessEnv, paths: DevPaths, piArgs: string[], fs?: PiFs): { command: string; args: string[] };
