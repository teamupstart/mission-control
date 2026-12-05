import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

const MAX_KEY_BYTES = 4096;

/** Keep the key out of the daemon environment and every shared child-env builder. */
export async function readFactoryApiKey(stateDir: string): Promise<string | null> {
  try {
    const file = await open(join(stateDir, "FACTORY_API_KEY"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return null;
      const buffer = Buffer.alloc(MAX_KEY_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_KEY_BYTES || bytesRead !== stat.size) return null;
      const key = buffer.toString("utf8", 0, bytesRead).trim();
      return key && !/\s|\p{Cc}|\uFFFD/u.test(key) ? key : null;
    } finally {
      await file.close();
    }
  } catch {
    // A missing or unreadable credential is a setup problem, not an error to log.
    return null;
  }
}
