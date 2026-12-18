// The GitHub CLI release Mission Control needs, shared by Setup and the clone service.

/** Mission Control depends on GitHub CLI behavior only present from this release onward. */
export const GH_MINIMUM_VERSION = "2.100.0";

/** Parse only stable `gh version X.Y.Z` output and compare numeric components. */
export function ghVersionAtLeast(versionOutput: string, minimum: string): boolean | null {
  const match = /^gh version (\d+)\.(\d+)\.(\d+)(?:\s|$)/m.exec(versionOutput);
  if (!match) return null;
  const installed = match.slice(1, 4).map(Number);
  const required = minimum.split(".").map(Number);
  for (let index = 0; index < required.length; index++) {
    if (installed[index]! > required[index]!) return true;
    if (installed[index]! < required[index]!) return false;
  }
  return true;
}
