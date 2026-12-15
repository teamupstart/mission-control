// Which default indexed directories a Trusted folders default trusts: silently, when a fresh
// database is created (`createAppConfig`), and as the one-time offer an upgraded install is shown
// in Settings > Setup > Repositories (`GET /api/trust/folders/offer`). One rule for both, so the
// card never offers a folder a fresh install would have left alone.
//
// Only a folder that exists is chosen: a default that is missing now is never trusted in advance,
// so an agent cannot create `~/code` later and clone into a folder nobody chose. Every candidate
// passes the validation `POST /api/trust/folders` applies (`validateTrustedFolder`), so a default
// that is a repository, at or above home, or inside Mission Control's own state is skipped.
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INDEXED_DIRECTORIES } from "@shared/repo-index.ts";
import { underTestRunner } from "../util/test-runner.ts";
import { validateTrustedFolder, type TrustedFolderValidation } from "./folder-validation.ts";

/**
 * Under the test runner, the only home a default is chosen from. Unset, a test worker chooses
 * nothing, so a fresh test database never trusts the developer's real `~/code` or `~/workspace`
 * and the suite answers the same on every machine. A test that exercises the defaults points this
 * at a temp home it built. Read only under the test runner; the daemon always uses its own home.
 */
export const TEST_SEED_HOME_VARIABLE = "MISSION_TEST_TRUSTED_FOLDERS_SEED_HOME";

/** The home whose default directories are candidates: the daemon's own, or null to choose none. */
export function trustedFolderSeedHome(): string | null {
  if (!underTestRunner()) return homedir();
  return process.env[TEST_SEED_HOME_VARIABLE]?.trim() || null;
}

export interface TrustedFolderSeedOptions {
  /** The home the defaults are read under; null chooses nothing. */
  home: string | null;
  /**
   * Whether an environment variable sets the repository index (`MISSION_WORKSPACE_DIRS`). Then
   * the operator named the indexed directories explicitly, the defaults are not indexed, and
   * nothing is chosen.
   */
  environmentManaged: boolean;
  /** Phase 2's folder validation; injectable for tests. */
  validate?: (input: string) => TrustedFolderValidation;
}

/**
 * The resolved paths to trust, in `DEFAULT_INDEXED_DIRECTORIES` order, each once: every default
 * indexed directory under `home` that exists and passes the folder validation. Pure apart from
 * reading the disk, and safe inside the schema transaction: it reads no database row.
 */
export function trustedFolderSeed(options: TrustedFolderSeedOptions): string[] {
  if (options.home === null || options.environmentManaged) return [];
  const validate = options.validate ?? validateTrustedFolder;
  const chosen: string[] = [];
  for (const directory of DEFAULT_INDEXED_DIRECTORIES) {
    const valid = validate(join(options.home, directory.replace(/^~\//, "")));
    if (valid.ok && !chosen.includes(valid.path)) chosen.push(valid.path);
  }
  return chosen;
}
