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

export function parseArgs(argv: string[]): { fresh: boolean; help: boolean; claudeArgs: string[] };
export function devPaths(repoRoot: string): DevPaths;
export function stackEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function setupCommand(repoRoot: string): { command: string; args: string[] };
export function claudeEnv(base: NodeJS.ProcessEnv, port: number, paths: DevPaths): NodeJS.ProcessEnv;
export function claudeCommand(env: NodeJS.ProcessEnv, paths: DevPaths, claudeArgs: string[]): { command: string; args: string[] };
export function assertScratchHome(repoRoot: string, stateHome: string): void;
