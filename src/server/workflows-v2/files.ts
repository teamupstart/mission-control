import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR } from "../config.ts";

// V2's evidence folder: attached files, command output and each round's diff, named by content.
// A file that two rows name is stored once, and goes when no row names it any more.

export const V2_EVIDENCE_DIR = join(STATE_DIR, "workflow-v2-evidence");

const SHA = /^[0-9a-f]{64}$/;

export class V2Files {
  constructor(private readonly root: string = V2_EVIDENCE_DIR) {}

  path(sha256: string): string {
    if (!SHA.test(sha256)) throw new Error("not a stored file's hash");
    return join(this.root, sha256.slice(0, 2), sha256);
  }

  write(data: Buffer): string {
    const sha256 = createHash("sha256").update(data).digest("hex");
    const path = this.path(sha256);
    if (this.read(sha256)?.equals(data)) {
      // Young again, so a sweep leaves it alone until a row names it.
      utimesSync(path, new Date(), new Date());
      return sha256;
    }
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.part`;
    try {
      writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return sha256;
  }

  /** The file's bytes, or null when retention or the operator removed it. */
  read(sha256: string | null): Buffer | null {
    if (!sha256) return null;
    try {
      return readFileSync(this.path(sha256));
    } catch {
      return null;
    }
  }

  /** Remove every file no row names. A file younger than an hour may belong to a write in progress. */
  sweep(kept: ReadonlySet<string>, now: number): number {
    if (!existsSync(this.root)) return 0;
    let removed = 0;
    for (const folder of readdirSync(this.root)) {
      if (!/^[0-9a-f]{2}$/.test(folder)) continue;
      for (const name of readdirSync(join(this.root, folder))) {
        const path = join(this.root, folder, name);
        if (kept.has(name) || now - statSync(path).mtimeMs < 60 * 60 * 1_000) continue;
        rmSync(path, { force: true });
        removed += 1;
      }
    }
    return removed;
  }
}
