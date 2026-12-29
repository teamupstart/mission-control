// State homes holding a database from an earlier schema, for the update's database step.
import { chmodSync, closeSync, ftruncateSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const OLD_SCHEMA = 187;
const PAGE = 65_536;
export const HUGE_PAGES = 2 ** 25;

/** A small database an earlier build left behind, with one row to recognise it by. */
export function writeOldDatabase(home: string): string {
  const path = join(home, "harness.db");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA page_size=${PAGE}; PRAGMA journal_mode=DELETE;
    CREATE TABLE kept (value TEXT); INSERT INTO kept VALUES ('operator data'); PRAGMA user_version=${OLD_SCHEMA};`);
  db.close();
  return path;
}

/**
 * The same database claiming 2 TiB, as a sparse file that occupies almost nothing. No test disk
 * has room to back it up, so the production space check refuses on its own, with nothing injected.
 */
export function writeUnbackupableDatabase(home: string): string {
  const path = writeOldDatabase(home);
  const fd = openSync(path, "r+");
  try {
    ftruncateSync(fd, HUGE_PAGES * PAGE);
    const pages = Buffer.alloc(4);
    pages.writeUInt32BE(HUGE_PAGES);
    writeSync(fd, pages, 0, 4, 28); // The header's own page count, which SQLite reports.
  } finally { closeSync(fd); }
  return path;
}

/** Give `bundle` the real database step, run from source: tests must pass without a build. */
export function installDatabaseStep(bundle: string): void {
  const entry = join(bundle, "Contents/Resources/app/dist/server/prepare-database.mjs");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `import { register } from ${JSON.stringify(pathToFileURL(join(REPO, "node_modules/tsx/dist/esm/api/index.mjs")).href)};
register();
await import(${JSON.stringify(pathToFileURL(join(REPO, "src/server/prepare-database.ts")).href)});
`);
}

/** Replace the database step with a script of the test's own. */
export function installScriptedStep(bundle: string, source: string): void {
  const entry = join(bundle, "Contents/Resources/app/dist/server/prepare-database.mjs");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, source);
  chmodSync(entry, 0o644);
}
