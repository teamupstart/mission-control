import type { RepositoryReviewProvider } from "@shared/repository-access.ts";

type ProviderVersion = readonly [major: number, minor: number, patch: number];
/**
 * The oldest build of each CLI whose read-only repository tool setup the executable probe
 * verified. Newer builds are trusted to keep that setup, so each one is accepted here and still
 * has to pass the startup tool-inventory, MCP server and effort checks, which refuse an extra
 * tool with their own reason. To raise a floor, run
 * `node --import tsx scripts/probe-repository-providers.mjs` against the new build and update
 * the version here once its isolation assertions pass.
 */
const MINIMUM_PROVIDER_BUILDS: Record<
  RepositoryReviewProvider,
  { pattern: RegExp; minimum: ProviderVersion }
> = {
  codex: { pattern: /^codex-cli (\d{1,9})\.(\d{1,9})\.(\d{1,9})$/, minimum: [0, 166, 0] },
  claude: { pattern: /^(\d{1,9})\.(\d{1,9})\.(\d{1,9}) \(Claude Code\)$/, minimum: [2, 1, 319] },
};
/**
 * Whether `--version` output names a build at or above the provider's floor. Components compare
 * numerically, so 2.1.1000 is newer than 2.1.319. Output in any other shape, including a
 * prerelease suffix or another CLI's banner, is refused.
 */
export function isSupportedProviderBuild(
  provider: RepositoryReviewProvider,
  versionOutput: string,
): boolean {
  const { pattern, minimum } = MINIMUM_PROVIDER_BUILDS[provider];
  const match = pattern.exec(versionOutput.trim());
  if (!match) return false;
  const version = match.slice(1, 4).map(Number);
  for (const [index, floor] of minimum.entries()) {
    const component = version[index]!;
    if (component !== floor) return component > floor;
  }
  return true;
}
