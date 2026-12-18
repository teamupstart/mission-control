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
