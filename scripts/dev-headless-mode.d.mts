export const DEV_PORT: number;
export const STATE_DIR_NAME: string;
export const USAGE: string;

export interface DevPaths {
  stateHome: string;
  logsDir: string;
  tokenFile: string;
  claudeSettings: string;
  pluginDir: string;
}

export interface Launcher {
  label: string;
  command(env: NodeJS.ProcessEnv, paths: DevPaths, args: string[]): { command: string; args: string[] };
}

/** The agents `LAUNCHERS` opens. Adding a launcher adds its name here. */
export type AgentName = "claude";
export const LAUNCHERS: Readonly<Record<AgentName, Launcher>>;
export const DEFAULT_AGENT: AgentName;

/** What `mctl setup` is handed: `--shapers <path>` and `--caller <name>`, each present only when given. */
export interface SetupFlags { shapers?: string; caller?: string }
export function parseArgs(argv: string[], launchers?: Readonly<Record<string, Launcher>>): { fresh: boolean; help: boolean; agent: string; harnessArgs: string[] } & SetupFlags;
export function devPaths(repoRoot: string): DevPaths;
export function stackEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupCommand(repoRoot: string, flags?: SetupFlags): { command: string; args: string[] };
export function claudeEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function claudeCommand(env: NodeJS.ProcessEnv, paths: DevPaths, claudeArgs: string[]): { command: string; args: string[] };
export function assertScratchHome(repoRoot: string, stateHome: string): void;
