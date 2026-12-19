import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** Write a real partial record and then report a failed append. */
export function failFactoryReplyWrites(t: TestContext, failures: number) {
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    const [fd, data] = args;
    if (failures > 0 && typeof fd === "number" && typeof data === "string" && data.includes('"role":"assistant"')) {
      failures--;
      const bytes = Buffer.from(data);
      write(fd, bytes.subarray(0, bytes.length - 2));
      throw Object.assign(new Error("Simulated partial transcript write"), { code: "ENOSPC" });
    }
    write(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}
