import { execFileSync } from "node:child_process";

/**
 * The environment a fixture's git calls run in: the test's own, without the repository-location
 * variables a developer's shell or a hook may export. `git -C <dir>` does not override an exported
 * `GIT_DIR` or `GIT_WORK_TREE`, so without this a fixture's `add` and `commit` could land in the
 * developer's own checkout.
 */
export const FIXTURE_GIT_ENV: NodeJS.ProcessEnv = (() => {
  const env = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_INDEX_FILE",
  ]) delete env[name];
  return env;
})();

/**
 * A fresh checkout at `dir` (which must already exist) on `main`, with one empty commit and
 * neither setup file, so its setup view says `show`. Every git call runs in `FIXTURE_GIT_ENV`.
 */
export function initRepoNeedingSetup(dir: string): string {
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: FIXTURE_GIT_ENV });
  execFileSync("git", ["-C", dir, "-c", "user.email=t@test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "seed"], { env: FIXTURE_GIT_ENV });
  return dir;
}
