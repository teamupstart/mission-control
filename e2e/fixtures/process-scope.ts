import { appendFileSync, chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../test/temp-root.mjs";

/**
 * A `ps` for a fixture daemon, installed through the catalog's `MISSION_PS_BIN` override, whose
 * full process listings report only this Playwright worker's process tree, PID 1, and the PIDs a
 * spec names with `allow`. Every other invocation runs the real `ps` unchanged.
 *
 * Recovery without a tracked child lifetime has to treat any process born during the crashed
 * daemon's tenure as possibly its child, so on a shared host an unrelated process (another
 * worker's orphan, an OS helper) can be named, or can keep a refusal standing for as long as it
 * lives. A spec that asserts which process is named, or that the refusal clears, scopes the
 * inventory to the processes it owns. The daemon's decision logic is unchanged: it still sees the
 * fixture child after the child is reparented, and every in-scope process it must rule out.
 */
export function scopedProcessInventory(root = process.pid) {
  const dir = tempDir("mc-ps-scope-");
  const allowed = join(dir, "allow");
  const ps = join(dir, "ps");
  const real = existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
  writeFileSync(allowed, "");
  // Only the two listing shapes whose PID column is known are filtered: `uid=,pid=,…`
  // (the lifetime read) and `pid=,…`. A PID is in scope when it is allowed by name or its
  // parent chain reaches `root`. Lines without a PID in that column pass through.
  writeFileSync(ps, String.raw`#!/bin/sh
real='${real}'
case " $* " in *" -A"*) ;; *) exec "$real" "$@" ;; esac
case "$*" in
  *"uid=,pid="*) col=2 ;;
  *"-o pid="*|*"-Ao pid="*) col=1 ;;
  *) exec "$real" "$@" ;;
esac
out=$("$real" "$@"); code=$?
{ "$real" -A -o pid= -o ppid=; echo ---; printf '%s\n' "$out"; } | /usr/bin/awk -v root=${root} -v allow='${allowed}' -v col="$col" '
BEGIN { keep[1] = 1; keep[root + 0] = 1; while ((getline line < allow) > 0) if (line != "") keep[line + 0] = 1 }
function scoped(p,    q, d) {
  if (p in keep) return 1
  q = p
  for (d = 0; d < 256 && (q in parent); d++) { q = parent[q]; if (q == root + 0) return 1; if (q <= 1) return 0 }
  return 0
}
!body && $0 == "---" { body = 1; next }
!body { if (NF == 2) parent[$1 + 0] = $2 + 0; next }
$col !~ /^[0-9]+$/ || scoped($col + 0) { print }
'
exit $code
`);
  chmodSync(ps, 0o755);
  return {
    /** The wrapper's absolute path, for `MISSION_PS_BIN`. */
    ps,
    /** Keep a process the spec owns in scope after it leaves this worker's tree. */
    allow: (pid: number) => appendFileSync(allowed, `${pid}\n`),
    /** Forget every allowed PID before the next test. */
    reset: () => writeFileSync(allowed, ""),
  };
}
