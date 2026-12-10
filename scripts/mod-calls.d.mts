export interface ModCallsAllowlist {
  exact: string[];
  prefixes: string[];
}
export function isAllowedModCall(path: string, allowed: ModCallsAllowlist): boolean;
export function pathLiterals(source: string, fileName?: string): string[];
export function findDisallowedModCalls(root: string, dir?: string): { file: string; path: string }[];
export function findDisallowedModCallsIn(root: string, files: readonly string[]): { file: string; path: string }[];
