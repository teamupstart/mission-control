/** Reasons are stored and shown: keep them bounded and free of absolute paths. */
export function sanitizeReason(reason: string): string {
  // An absolute or home path goes. A path with spaces in it is several runs, so a run holding a
  // slash that continues one goes too, and no folder name survives into history, the summary or
  // a notice. A relative path inside a checkout, such as `.evidence/bin/pnpm`, is the operator's
  // clue and stays.
  let out = reason.replace(/(^|[\s(:'"`])[/~][^\s'"`),;:]*/g, "$1…");
  for (let previous = ""; previous !== out;) {
    previous = out;
    out = out.replace(/…\s+[^\s'"`(),;:]*\/[^\s'"`(),;:]*/g, "…");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 200) || "no reason was given";
}
