import { statSync } from "node:fs";
import { readAgyVersion, AGY_PROBE_TIMEOUT_MS } from "../setup/agy.ts";
import { run, type RunResult } from "../util/exec.ts";

// The minimum Antigravity CLI (`agy`) version Mission Control will run on (decision D16 of
// `docs/plans/gemini-antigravity-migration/plan.md`).
//
// ONE gate for every `agy` spawn: the offline `headless` runner (Phase 6) and the session driver
// (Phase 3) both call `requireAgyVersion` before they start `agy acp`, so the two can never
// disagree about which install is new enough. Older versions are refused with the `agy update`
// remedy; newer ones are allowed.

/**
 * The oldest `agy` Mission Control supports.
 *
 * 1.5.28 is the version `scripts/probe-antigravity.ts` measured (`spike-findings.md`). It is also
 * the first release in which `session/resume` no longer races agy's own background auto-resume
 * and message chunks carry a per-turn `messageId`. Raise it only together with a new recording.
 */
export const AGY_MINIMUM_VERSION = "1.5.28";

/** What the operator runs to move past the gate. */
export const AGY_UPDATE_COMMAND = "agy update";

/** The numeric `major.minor.patch` of a version string, or null when it has none. */
function versionParts(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Whether `version` is at least `minimum`, comparing `major.minor.patch` numerically.
 *
 * A pre-release or build suffix is ignored, so `1.5.28-rc1` counts as 1.5.28. A string with no
 * numeric version is never new enough.
 */
export function agyVersionAtLeast(version: string, minimum: string = AGY_MINIMUM_VERSION): boolean {
  const have = versionParts(version);
  const need = versionParts(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < 3; index++) {
    if (have[index]! !== need[index]!) return have[index]! > need[index]!;
  }
  return true;
}

/** Why an `agy` install is refused. The message names the remedy and never the account. */
export class AgyVersionError extends Error {
  constructor(
    /** `too-old` below the minimum; `unreadable` when `agy --version` gave no version. */
    readonly kind: "too-old" | "unreadable",
    /** The version agy printed, or null when it printed none. */
    readonly version: string | null,
  ) {
    super(
      kind === "too-old"
        ? `Antigravity CLI ${version} is older than ${AGY_MINIMUM_VERSION}, the oldest version Mission Control supports. Run \`${AGY_UPDATE_COMMAND}\` in a terminal, then try again.`
        : `Mission Control could not read the Antigravity CLI's version, so it cannot check it is at least ${AGY_MINIMUM_VERSION}. Run \`agy --version\` in a terminal; if it fails, reinstall agy or run \`${AGY_UPDATE_COMMAND}\`.`,
    );
    this.name = "AgyVersionError";
  }
}

export interface AgyVersionGateDeps {
  /** Run `agy --version`. Tests replace it; the default is the bounded `run` helper. */
  readVersion?: (executable: string, signal?: AbortSignal) => Promise<RunResult>;
  /** The file's identity, so a reinstall in place is read again. Null when it cannot be read. */
  identity?: (executable: string) => string | null;
}

/** Verdicts by executable path and file identity, so a job does not spawn `--version` each time. */
const verdicts = new Map<string, { identity: string; version: string }>();

function fileIdentity(executable: string): string | null {
  try {
    const stat = statSync(executable);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * The version of the `agy` at `executable`, or a thrown `AgyVersionError` when it is older than
 * `AGY_MINIMUM_VERSION` or prints no version at all.
 *
 * Fails CLOSED: an install whose version cannot be read is refused, because the gate exists to
 * keep every protocol shape the fixtures pin, and "unknown" is not evidence of any of them. A
 * passing verdict is remembered for the same file (path, inode, size and mtime), so `agy update`
 * replacing the binary is read again on the next call. A refusal is never cached.
 */
export async function requireAgyVersion(
  executable: string,
  signal?: AbortSignal,
  deps: AgyVersionGateDeps = {},
): Promise<string> {
  const identity = (deps.identity ?? fileIdentity)(executable);
  const known = verdicts.get(executable);
  if (identity !== null && known?.identity === identity) return known.version;
  const read = deps.readVersion
    ?? ((bin: string, abort?: AbortSignal) => run(bin, ["--version"], { timeoutMs: AGY_PROBE_TIMEOUT_MS, signal: abort }));
  const version = readAgyVersion(await read(executable, signal));
  signal?.throwIfAborted();
  if (!version) throw new AgyVersionError("unreadable", null);
  if (!agyVersionAtLeast(version)) throw new AgyVersionError("too-old", version);
  if (identity !== null) verdicts.set(executable, { identity, version });
  return version;
}

/** Forget every remembered verdict. For tests. */
export function resetAgyVersionGate(): void {
  verdicts.clear();
}
