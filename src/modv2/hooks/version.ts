import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { MOD_API, MOD_VERSION } from "../../mod/constants.ts";

/**
 * Whether this mod and the daemon it reached agree on version, from the registration answer's
 * `daemonVersion` and `minModApi`. Pure, so `register.ts` only wires it in.
 *
 * v1 reads the same two fields (`src/mod/core.ts`, `src/mod/banner.ts`): a daemon whose `minModApi`
 * is newer than the mod's `MOD_API` no longer serves it, so the mod stops calling it, and a version
 * that differs either way is worth one line pointing at the fix. v2 says the same through its own
 * surfaces: one toast, the banner's daemon line and the inbox pane's notice.
 *
 * - `refused`: the daemon needs a newer mod API. Nothing past the registration is called.
 * - `daemonNewer`: the daemon was updated and the mod was not. a rebuild matches it.
 * - `modNewer`: the mod was updated and the running daemon is older. Restarting or updating Mission
 *   Control is the fix; a rebuild then matches it.
 * - `match`: nothing to say, including an answer without the version fields (a daemon too old to
 *   send them), since there is nothing to compare.
 */
export type VersionVerdict =
  | { kind: "match" }
  | { kind: "refused"; daemon: string; mod: string }
  | { kind: "daemonNewer"; daemon: string; mod: string }
  | { kind: "modNewer"; daemon: string; mod: string };

/** What this build is: its version (`__MOD_VERSION__`) and the routes it reads (`MOD_API`, in plugin.json). */
export interface ModIdentity {
  version: string;
  api: number;
}

export const THIS_MOD: ModIdentity = { version: MOD_VERSION, api: MOD_API };

/** The two fields read, optional so an answer that lacks them is told apart from one that disagrees. */
type VersionFields = { daemonVersion?: string; minModApi?: number };

/** `major.minor.patch` as numbers, or null for a version that is not one (a prerelease tag is ignored). */
function release(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Negative when `a` is older than `b`, positive when newer, zero when the releases are the same. */
function compareReleases(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

export function versionVerdict(answer: VersionFields, mod: ModIdentity = THIS_MOD): VersionVerdict {
  const daemon = answer.daemonVersion ?? "";
  if (typeof answer.minModApi === "number" && answer.minModApi > mod.api) return { kind: "refused", daemon, mod: mod.version };
  if (daemon === "" || daemon === mod.version) return { kind: "match" };
  const ours = release(mod.version);
  const theirs = release(daemon);
  // Versions that differ but cannot be ordered: say the mod is behind, since a rebuild fixes that case.
  const order = ours && theirs ? compareReleases(ours, theirs) : -1;
  if (order === 0) return { kind: "match" };
  return order < 0 ? { kind: "daemonNewer", daemon, mod: mod.version } : { kind: "modNewer", daemon, mod: mod.version };
}

/**
 * How a mod that does not match the daemon is replaced. `mctl setup` installs v1 in this release, so
 * it cannot fix a v2 that was loaded by hand: the fix is a v2 build from the Mission Control checkout
 * that matches the daemon, loaded the way v2 was.
 */
export const BUILD_COMMAND = "npm run build:modv2";
export const LOAD_COMMAND = "claude --plugin-dir dist/modv2/mission-controller";
const REBUILD = `Run \`${BUILD_COMMAND}\` in the matching Mission Control checkout, then restart Claude Code with \`${LOAD_COMMAND}\`.`;

/** Mission Control with its version, when the daemon said it. */
const named = (daemon: string): string => (daemon === "" ? "Mission Control" : `Mission Control ${daemon}`);

/**
 * How a client names itself and what restarting it means, so every client tells a version
 * disagreement in the same sentences. The Claude Code mod is the default; the Pi extension passes
 * its own words.
 */
export interface ClientWords {
  /** What the client calls itself in "needs a newer {self}" and "This {self} ({version})". */
  self: string;
  /** The program restarted to load a new build. */
  restart: string;
  /** The sentence that tells how to get a build that matches the daemon. */
  rebuild: string;
  /** The command alone, for the banner when it has no room for the sentence. */
  fix: string;
}

export const CLAUDE_CLIENT_WORDS: ClientWords = { self: "mod", restart: "Claude Code", rebuild: REBUILD, fix: BUILD_COMMAND };

/** The one line a version disagreement is told in, as a toast. `match` has none. */
export function versionNoticeText(verdict: VersionVerdict, words: ClientWords = CLAUDE_CLIENT_WORDS): string | null {
  switch (verdict.kind) {
    case "match":
      return null;
    case "refused":
      return `${named(verdict.daemon)} needs a newer ${words.self} than ${verdict.mod}. ${words.rebuild}`;
    case "daemonNewer":
      return `Mission Control ${verdict.daemon} is newer than this ${words.self} (${verdict.mod}). ${words.rebuild}`;
    case "modNewer":
      return `This ${words.self} (${verdict.mod}) is newer than Mission Control ${verdict.daemon}. Update Mission Control, then restart ${words.restart}.`;
  }
}

/**
 * The HTTP status a refused registration is reported with: 426 Upgrade Required. The daemon never
 * sends it; the guard below makes it, so every caller of `register` reads the refusal the same way.
 */
export const MOD_API_REFUSED_STATUS = 426;

/** Whether a daemon result is the guard's refusal. */
export function isModApiRefusal(result: DaemonResult<unknown>): boolean {
  return result.kind === "error" && result.status === MOD_API_REFUSED_STATUS;
}

type Register = () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;

/**
 * Wraps the session's one registration. Each verdict's line is handed to `notify` once, the first
 * time it is seen. A refusal is then kept: every later call answers it again without reaching the
 * daemon, so the banner, the inbox and the launcher all stop calling routes this mod cannot use.
 * Starting the wiring again (a new session, `/clear`) makes a new guard, which asks once more.
 */
export function guardRegistration(
  register: Register,
  notify: (text: string) => void,
  mod: ModIdentity = THIS_MOD,
  words: ClientWords = CLAUDE_CLIENT_WORDS,
): Register {
  let refusal: DaemonResult<HomeSessionRegistrationAnswer> | null = null;
  const told = new Set<VersionVerdict["kind"]>();
  return async () => {
    if (refusal) return refusal;
    const answer = await register();
    if (answer.kind !== "ok") return answer;
    const verdict = versionVerdict(answer.value, mod);
    const text = versionNoticeText(verdict, words);
    if (text === null) return answer;
    if (!told.has(verdict.kind)) {
      told.add(verdict.kind);
      notify(text);
    }
    if (verdict.kind !== "refused") return answer;
    refusal = { kind: "error", status: MOD_API_REFUSED_STATUS, message: text };
    return refusal;
  };
}
